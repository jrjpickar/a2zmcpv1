// Module worker for Kokoro-82M. kokoro-js 1.2.1 web bundle is vendored (public/vendor, Apache-2.0). Model and voice files
// come from Hugging Face and the ONNX runtime wasm from jsDelivr; the browser caches both after the first call.
import { cleanGpuAudio } from './kokoro-audio.mjs';
const LIBRARY = new URL('./vendor/kokoro.web.js', import.meta.url).href;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const cancelled = new Set();
let tts = null;
let acknowledgement = null;
let backend = 'wasm';
let queue = Promise.resolve();

// WebGPU is opt-in. Its clock-tone artifacts are cleaned before playback. A missing/failed GPU
// falls back to q8 CPU, including failure during warm-up, without changing the selected voice.
async function pick(device, dtype) {
  if (device === 'wasm') return { device: 'wasm', dtype: dtype || 'q8' };
  try {
    if (self.navigator?.gpu && await self.navigator.gpu.requestAdapter()) return { device: 'webgpu', dtype: dtype || 'fp32' };
  } catch { /* no usable GPU */ }
  return { device: 'wasm', dtype: 'q8' };
}

function load({ device, dtype, voice }) {
  tts ??= (async () => {
    const { KokoroTTS } = await import(LIBRARY);
    const chosen = await pick(device, dtype);
    let model;
    const initialize = async options => {
      model = await KokoroTTS.from_pretrained(MODEL, options);
      // Compile during preload and keep the result as the zero-inference acknowledgement.
      const audio = await model.generate('One moment.', { voice: voice || 'af_heart' });
      return { samples: options.device === 'webgpu' ? cleanGpuAudio(audio.audio, audio.sampling_rate) : new Float32Array(audio.audio), rate: audio.sampling_rate };
    };
    try {
      acknowledgement = await initialize(chosen);
      backend = chosen.device;
    } catch (error) {
      if (chosen.device !== 'webgpu') throw error;
      try { await model?.model?.dispose?.(); } catch { /* release the failed GPU session if possible */ }
      acknowledgement = await initialize({ device: 'wasm', dtype: 'q8' });
      backend = 'wasm';
    }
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
        if (cancelled.has(id)) break;
        const samples = backend === 'webgpu' ? cleanGpuAudio(audio.audio, audio.sampling_rate) : new Float32Array(audio.audio);
        const generationMs = Math.round(performance.now() - started);
        self.postMessage({ type: 'chunk', id, samples, rate: audio.sampling_rate, generationMs }, [samples.buffer]);
      }
      self.postMessage({ type: 'batch-done', id });
    } catch (error) {
      self.postMessage({ type: 'error', id, message: String(error?.message || error) });
    }
  });
};
