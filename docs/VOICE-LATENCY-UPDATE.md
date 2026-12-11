# Voice latency update — 2026-12-11

## Changes

- The Kokoro browser path opts into streamed model sentences. Speech can start before the model completes its reply.
- Replies default to one or two short sentences; callers can request more detail. Non-reasoning models use a 128-token default for short answers. GPT-OSS retains the existing 256-token allowance because hidden reasoning shares that budget. Existing `VOICE_MAX_OUTPUT_TOKENS` settings still take precedence.
- Custom instructions are cached for one minute, with concurrent reads combined and separate stores kept isolated. Call start primes this cache.
- An authenticated `prepare` action discovers speech settings before Start. It does not redeem a Slack link, create a session, or spend quota.
- Kokoro downloads and warms as the voice panel opens. The page shows Voice ready only after model loading and warm-up succeed.
- The model stays loaded between calls on the same page. Leaving the page releases the worker and audio resources.
- Warm-up generates and caches “One moment.” Spoken Kokoro acknowledgements reuse that audio without another model inference. The answer stops the acknowledgement immediately; the previous four-second wait is removed. Server-side acknowledgement rotation is unchanged.
- Worker inference is serial. Canceled jobs cannot play late audio, and streamed replies are not repeated when the final result arrives.
- The standalone voice page and speech worker send isolation headers so compatible browsers can use multithreaded CPU WASM. The voice-only CSP also permits ONNX's generated blob module, which was blocked by the previous policy. Dashboard and embedded-app policies remain unchanged.
- The voice page reports first answer audio and Kokoro generation time versus audio duration. Browser speech remains the fallback when Kokoro fails before the answer starts; a partially spoken answer is not replayed from the beginning.

## Environment and deployment

No new environment variables, dependencies, database changes, or TTS service are required. Existing Kokoro, model, provider approval, and server TTS settings are honored. Older clients and the server TTS path retain their existing response format.

Upload all files from the ZIP at their repository-relative paths, using the existing GitHub-to-VM deployment process. The archive is a patch, not a complete repository. After deployment, hard-refresh the voice page so the page controller and worker use the same version. This update has not been deployed by Codex.

## Verification and limits

- Full local regression suite: 341 passed, zero failed.
- Repository validation: function imports, sample sandbox query, and static preview build passed.
- New regression coverage includes fragmented SSE/UTF-8, decimal handling, provider failure before and after speech, cancellation, instruction cache expiry/isolation, authenticated preparation without Slack redemption, early loading, worker reuse, cached acknowledgements, ordered playback, and no duplicate speech.
- Actual headless Chrome confirmed an isolated page and worker with SharedArrayBuffer available. The real q8/CPU Kokoro model loaded and generated playable audio after the CSP correction.
- CPU generation remains hardware-dependent. On this Mac, two short tests needed about 5.6 and 16 seconds of inference for about 1.3 seconds of audio. The final worker also played its cached acknowledgement without a new inference. These are local browser measurements, not production call timings. Earlier loading removes startup from the call path when loading finishes before the first turn; it cannot make an underpowered CPU generate speech in real time. A fresh browser also still needs the initial model download.
- No post-deployment latency or microphone/audio-quality result is claimed. Confirm on the actual caller's browser after upload, using the new timings.
