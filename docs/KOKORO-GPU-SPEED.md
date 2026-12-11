# Faster Kokoro, same Michael voice — 2026-12-11

## Measured result

Local headless Chrome benchmarks on this four-core Mac used the existing `am_michael` voice. These are generation timings, not production call latency or model-download timings.

| Browser backend | Model | Threads | Repeated “Cash is healthy.” generation |
| --- | --- | --- | --- |
| CPU WASM | q8 | 1 | 6.5–7.1 s |
| CPU WASM | q8 | 2 | 4.6–4.8 s |
| CPU WASM | q8 | 4 | 5.7–7.8 s |
| CPU WASM | q4 | 2 | 3.8–4.1 s |
| WebGPU | fp32 | 2 for CPU fallback work | 1.2–1.6 s |
| WebGPU | q4f16 | 2 for CPU fallback work | 1.3–1.7 s |

For a longer synthetic sentence (“Cash is healthy. Twilio balance is twenty four dollars.”), q8 CPU needed 11.1 s and fp32 GPU needed 3.1 s: approximately 3.6 times faster. The production worker with GPU cleanup enabled also produced first answer audio in about 1.6 s in Chrome. Initial GPU loading/warm-up still takes longer and starts when the voice page opens.

## Why GPU was previously avoided

The raw GPU sample reproduced a 4.8 kHz clock tone, its 9.6 kHz harmonic, DC offset, and an isolated terminal spike after quiet padding. The new GPU-only cleanup removes the clock tones with narrow filters, removes DC offset, and detects that terminal-padding spike. Speech that continues to the end fails the quiet-padding check and is retained.

The cleanup does not apply to CPU output and does not replace the speaker or increase playback speed. Tests verify that a speech-frequency fundamental is retained, clock tones/DC are suppressed, caller PCM is not mutated, and invalid waveforms are rejected. A cleaned synthetic speech sample is supplied separately for listening. Signal tests are not a substitute for checking audio quality on the actual caller's device.

## Enable after uploading this patch

Change two **existing** environment values on the A2Z service:

```dotenv
VOICE_KOKORO_DEVICE=webgpu
VOICE_KOKORO_DTYPE=fp32
```

Keep `VOICE_KOKORO_VOICE=am_michael`. No new environment variable, dependency, external TTS provider, or additional VM service is required. Keep server TTS off for browser Kokoro.

Use the existing deployment process and recreate the A2Z container through that process so changed environment values take effect. Hard-refresh the call page and open a fresh `/call-a2z` link. Leave **Use fast local voice** unchecked; that separate option bypasses Kokoro.

## Fallback and limits

- GPU availability and speed depend on the caller's browser and hardware. GPU mode remains an explicit opt-in.
- If no GPU adapter is available, GPU model loading fails, or GPU warm-up fails, the worker falls back to q8 CPU while retaining Michael. It does not fall back to the larger fp32 CPU model.
- First-time GPU download is about 326 MB. Cached, warmed inference is what the fast timings above describe.
- The first q4 CPU download attempt failed; a subsequent attempt succeeded. Its larger model and modest speed benefit were not selected as the recommended path.
- No production environment values were changed, and this patch was not deployed by Codex.

Model formats: [Kokoro model card](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX). Backend and thread configuration: [ONNX Runtime Web flags](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html).

Validation: 351 full-suite tests passed, zero failed. Repository function/sandbox validation passed. Real Chrome GPU-worker playback was measured with cleanup enabled.
