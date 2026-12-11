// Module worker for Kokoro-82M. kokoro-js 1.2.1 web bundle is vendored (public/vendor, Apache-2.0). Model and voice files
// come from Hugging Face and the ONNX runtime wasm from jsDelivr; the browser caches both after the first call.
const LIBRARY = new URL('./vendor/kokoro.web.js', import.meta.url).href;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const cancelled = new Set();
let tts = null;
let acknowledgement = null;
let queue = Promise.resolve();

// WebGPU (the graphics chip) is faster but adds a steady ~4.8 kHz whine, so the server only asks for it on opt-in.
// Without a GPU, q8 on wasm. With cross-origin isolation (voice page headers) wasm runs multi-threaded.
async function pick(device, dtype) {
  if (device === 'wasm') return { device: 'wasm', dtype: dtype || 'q8' };
  try {
    if (self.navigator?.gpu && await self.navigator.gpu.requestAdapter()) return { device: 'webgpu', dtype: dtype || 'fp32' };
  } catch { /* no usable GPU */ }
  return { device: 'wasm', dtype: dtype === 'fp32' ? 'fp32' : 'q8' };
}

function load({ device, dtype, voice }) {
  tts ??= (async () => {
    const { KokoroTTS } = await import(LIBRARY);
    const chosen = await pick(device, dtype);
    let model;
    try {
      model = await KokoroTTS.from_pretrained(MODEL, chosen);
    } catch (error) {
      if (chosen.device !== 'webgpu') throw error;
      model = await KokoroTTS.from_pretrained(MODEL, { device: 'wasm', dtype: 'q8' }); // GPU failed: use the small CPU model.
    }
    // The first run compiles the model. Do it now so the first real reply is fast.
    const audio = await model.generate('One moment.', { voice: voice || 'af_heart' });
    acknowledgement = { samples: new Float32Array(audio.audio), rate: audio.sampling_rate };
    return model;
  })().catch(error => { tts = null; throw error; });
  return tts;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') return void cancelled.add(data.id);
  if (data.type === 'release') {
    queue = queue.then(() => { cancelled.delete(data.id); });
    return;
  }
  if (data.type === 'load') {
    try {
      await load(data);
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({ type: 'load-error', message: String(error?.message || error) });
    }
    return;
  }
  if (data.type === 'ack') {
    try {
      await load(data);
      if (!cancelled.has(data.id)) {
        const samples = new Float32Array(acknowledgement.samples);
        self.postMessage({ type: 'chunk', id: data.id, samples, rate: acknowledgement.rate, generationMs: 0 }, [samples.buffer]);
        self.postMessage({ type: 'batch-done', id: data.id });
      }
    } catch (error) {
      self.postMessage({ type: 'error', id: data.id, message: String(error?.message || error) });
    }
    return;
  }
  if (data.type !== 'speak') return;
  // ONNX inference must stay serial, including sentences arriving while a prior piece is generated.
  queue = queue.then(async () => {
    const { id } = data;
    try {
      const model = await load(data);
      // One piece at a time, so the first words play while the rest is still being generated.
      for (const chunk of data.chunks || []) {
        if (cancelled.has(id)) break;
        const started = performance.now();
        const audio = await model.generate(chunk, { voice: data.voice });
        const generationMs = Math.round(performance.now() - started);
        if (cancelled.has(id)) break;
        const samples = new Float32Array(audio.audio);
        self.postMessage({ type: 'chunk', id, samples, rate: audio.sampling_rate, generationMs }, [samples.buffer]);
      }
      self.postMessage({ type: 'batch-done', id });
    } catch (error) {
      self.postMessage({ type: 'error', id, message: String(error?.message || error) });
    }
  });
};
