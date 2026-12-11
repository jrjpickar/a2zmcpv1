# Withdrawn: browser GPU Kokoro recommendation

The GPU recommendation and audio-filter patch were withdrawn on 2026-12-11 after the caller reproduced the audible whine. Local timing and signal tests did not establish reliable audio quality on the caller's browser. Do not enable browser GPU synthesis.

Browser configuration and the worker now reject GPU mode, including stale webgpu/fp32 settings. The permanent speech work is a dedicated native CPU Kokoro service with a warmed model, bounded queue, sentence streaming, and a target-host latency gate. It must pass that gate before activation. See `deploy/tts/README.md`.
