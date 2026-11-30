// Module worker for Kokoro-82M. kokoro-js 1.2.1 web bundle is vendored (public/vendor, Apache-2.0). Model and voice files
// come from Hugging Face and the ONNX runtime wasm from jsDelivr; the browser caches both after the first call.
const LIBRARY = new URL('./vendor/kokoro.web.js', import.meta.url).href;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const cancelled = new Set();
let tts = null;

// WebGPU (the graphics chip) is several times faster than wasm; it needs the fp32 model (about 325 MB, cached once).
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
    await model.generate('Ready.', { voice: voice || 'af_heart' });
    return model;
  })().catch(error => { tts = null; throw error; });
  return tts;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') return void cancelled.add(data.id);
  if (data.type === 'load') {
    try {
      await load(data);
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({ type: 'load-error', message: String(error?.message || error) });
    }
    return;
  }
  if (data.type !== 'speak') return;
  const { id } = data;
  try {
    const model = await load(data);
    // One piece at a time, so the first words play while the rest is still being generated.
    for (const chunk of data.chunks || []) {
      if (cancelled.has(id)) break;
      const audio = await model.generate(chunk, { voice: data.voice });
      if (cancelled.has(id)) break;
      const samples = new Float32Array(audio.audio);
      self.postMessage({ type: 'chunk', id, samples, rate: audio.sampling_rate }, [samples.buffer]);
    }
    self.postMessage({ type: 'done', id });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: String(error?.message || error) });
  } finally {
    cancelled.delete(id);
  }
};
