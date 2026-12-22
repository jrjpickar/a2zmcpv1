// Kokoro-82M text to speech in the browser (kokoro-js in a module worker, so the page and mic stay responsive).
// Enabled by VOICE_KOKORO_VOICE on the server (for example am_michael). The first call downloads the model from
// Hugging Face (fp32 about 325 MB on WebGPU, q8 about 90 MB on CPU); the browser caches it. Audio plays piece by piece.
// Speakable text: no markdown symbols, then short pieces. The first piece is kept to a few words so audio starts fast.
export function speechChunks(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>|]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s[-•]\s/g, ', ')
    .replace(/([,;:]),/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  // Split only where punctuation is followed by a space, so 0.1226 stays one number.
  const sentences = plain.split(/(?<=[.!?]["')\]]*)\s+/).map(part => part.trim()).filter(Boolean);
  const chunks = [];
  for (const sentence of sentences) {
    const words = sentence.split(' ');
    if (!chunks.length && words.length > 10) {
      const comma = words.findIndex((word, i) => i >= 3 && i < 10 && /[,;:]$/.test(word));
      const cut = comma >= 0 ? comma + 1 : 6;
      chunks.push(words.slice(0, cut).join(' '), words.slice(cut).join(' '));
    } else if (words.length > 40) {
      for (let i = 0; i < words.length; i += 30) chunks.push(words.slice(i, i + 30).join(' '));
    } else {
      chunks.push(sentence);
    }
  }
  return chunks.filter(chunk => /[a-z0-9]/i.test(chunk));
}

// Eight words at most, so a CPU voice service answers each piece quickly.
export function shortPieces(text) {
  return speechChunks(text).flatMap(chunk => {
    const words = chunk.split(' ');
    const parts = [];
    for (let i = 0; i < words.length; i += 8) parts.push(words.slice(i, i + 8).join(' '));
    return parts;
  }).slice(0, 40);
}

// Kokoro pads each piece with a little silence at both ends. Played back to back that becomes a noticeable pause
// between sentences, so trim the quiet edges and keep a short margin so no word is clipped.
export function trimSilence(samples, rate, { threshold = 0.01, lead = 0.02, tail = 0.06 } = {}) {
  let first = 0, last = samples.length - 1;
  while (first < samples.length && Math.abs(samples[first]) < threshold) first++;
  if (first === samples.length) return samples;
  while (last > first && Math.abs(samples[last]) < threshold) last--;
  const from = Math.max(0, first - Math.round(lead * rate));
  const to = Math.min(samples.length, last + 1 + Math.round(tail * rate));
  return samples.subarray(from, to);
}

export function createKokoro({ voice, dtype = '', device = 'wasm' }) {
  let worker = null, loaded = null, context = null, next = 0;
  const jobs = new Map();

  async function preload() {
    if (loaded) return loaded;
    worker = new Worker(new URL('./kokoro-worker.mjs', import.meta.url), { type: 'module' });
    loaded = new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === 'ready') return resolve();
        if (data.type === 'load-error') return reject(new Error(data.message));
        jobs.get(data.id)?.(data);
      };
      worker.onerror = event => {
        const error = new Error(event.message || 'Kokoro worker failed.');
        reject(error);
        for (const job of jobs.values()) job({ type: 'error', message: error.message });
      };
    });
    worker.postMessage({ type: 'load', dtype, device, voice });
    return loaded;
  }

  // Call from a click so the browser allows playback.
  async function unlock() {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    if (!AudioEngine) throw new Error('Browser audio is unavailable.');
    context ??= new AudioEngine();
    await context.resume();
  }

  function dispose() {
    for (const job of [...jobs.values()]) job({ type: 'error', message: 'Voice closed.' });
    worker?.terminate();
    worker = null;
    loaded = null;
    void context?.close().catch(() => {});
    context = null;
  }

  function stream({ onStart, onChunk, cachedAck = false } = {}) {
    const id = ++next;

    const sources = new Set();
    let at = 0, started = false, streamDone = false, settled = false, stopped = false, batches = 0, resolve, reject;
    const done = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    const settle = (error) => {
      if (settled) return;
      settled = true;
      jobs.delete(id);
      if (error) reject(error); else resolve();
    };
    const check = () => { if (streamDone && !batches && !sources.size) settle(); };
    jobs.set(id, data => {
      if (stopped) return;
      if (data.type === 'chunk') {
        const samples = trimSilence(data.samples, data.rate);
        const buffer = context.createBuffer(1, samples.length, data.rate);
        buffer.copyToChannel(samples, 0);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        at = Math.max(at, context.currentTime + 0.05);
        source.start(at);
        at += buffer.duration;
        onChunk?.({ generationMs: data.generationMs, audioMs: Math.round(buffer.duration * 1000) });
        sources.add(source);
        source.onended = () => { sources.delete(source); check(); };
        if (!started) { started = true; onStart?.(); }
      } else if (data.type === 'batch-done') {
        batches--;
        check();
      } else if (data.type === 'error') {
        for (const source of sources) { try { source.stop(); } catch { /* already ended */ } }
        sources.clear();
        settle(new Error(data.message));
      }
    });
    const prepared = Promise.all([unlock(), preload()]);
    // Observe startup errors even if an empty stream is ended before its first sentence.
    void prepared.catch(error => settle(error));
    const job = {
      done,
      add(text) {
        if (stopped || settled || streamDone) return;
        const chunks = speechChunks(text);
        if (!chunks.length) return;
        batches++;
        void prepared.then(() => {
          if (!stopped && !settled) worker.postMessage({ type: cachedAck ? 'ack' : 'speak', id, chunks, voice, dtype, device });
        }).catch(error => settle(error));
      },
      end() { streamDone = true; check(); },
      stop() {
        if (stopped) return;
        stopped = true;
        worker?.postMessage({ type: 'cancel', id });
        worker?.postMessage({ type: 'release', id });
        for (const source of sources) { try { source.stop(); } catch { /* already ended */ } }
        sources.clear();
        settle();
      },
    };
    return job;
  }

  function speak(text, options) {
    const job = stream(options);
    job.add(text);
    job.end();
    return job;
  }

  function ack() {
    const job = stream({ cachedAck: true });
    job.add('One moment.');
    job.end();
    return job;
  }

  return { preload, unlock, speak, stream, ack, dispose };
}
