# Native Kokoro validation — 2026-12-11

Status: functional implementation tested; existing VM did **not** qualify for activation. No persistent speech service or live call-routing change was deployed.

## Confirmed regression

The caller reproduced the whine after enabling browser WebGPU. Read-only live checks confirmed `webgpu` / `fp32`, the cleanup worker, and its audio helper were present. This was not explained by a missing cleanup file. The GPU cleanup recommendation is withdrawn. Current code blocks GPU selection in both server configuration and the browser worker, including cached GPU settings.

## Permanent-path implementation

The native service keeps one Michael model on CPU, validates unfiltered PCM, warms before readiness, bounds the queue and cache, and skips canceled queued work. Native inference remains serialized when a request is canceled. Model files are versioned and hash-checked; dependency versions and CPU thread configuration are pinned.

The MCP integration now feeds complete model sentences to the service while the model is still streaming. Ready text appears before remaining speech finishes, and final results do not replay audio or duplicate text. A failed native service reports voice unavailable instead of silently changing speakers.

## Approved VM test

The caller approved a temporary isolated benchmark capped at 1 CPU and 1.5 GB RAM, with no published port or inference-time network. The app's environment and routing were unchanged. The same caps were used for both model formats.

- The Docker image built and all five Python service tests passed inside the container.
- Model/voice file checksums passed.
- The uncached HTTP benchmark failed when its first request timed out after 15 seconds. The tool now emits a structured failure after eight seconds instead of a traceback.
- Direct inference profiling confirmed that inference CPU cost, rather than only HTTP queueing, is material:

| Native CPU format | Synthetic phrase | Wall time | Process CPU time |
| --- | --- | --- | --- |
| int8 | One moment. | 6.893 s | 6.140 s |
| int8 | Your crew is fully assigned today. | 10.019 s | 8.597 s |
| int8 | Cash is healthy. | 6.972 s | 6.137 s |
| fp32 | One moment. | 6.511 s | 4.574 s |
| fp32 | Cash is healthy. | 2.580 s | 2.570 s |
| fp32 | Your crew is fully assigned today. | 4.697 s | 3.890 s |

These measurements include native text-to-audio work and are not cached. They do not establish performance on a larger/dedicated host. Peak observed direct-profile memory was about 305 MB for int8, so the observed result does not point to the 1.5 GB memory cap as the immediate bottleneck. One CPU was the authorized test allocation; higher allocations were not tested.

The target is six uncached short HTTP samples with p95 at or below 750 ms plus longer-sample generation faster than playback. The existing host under this allocation failed that gate. A cache hit of six milliseconds in the local Mac test is not evidence that uncached generation is fast.

## Validation and remaining decision

- 350 Node regression tests passed after removing the GPU DSP path.
- Five native service tests passed on the VM. Seven local Python tests passed after adding gate tests that reject cached, slow, and failed measurements. Coverage includes PCM/cache behavior, authorization, bounded queueing, queued disconnects, and cancellation serialization.
- Real local HTTP inference and cache-hit paths were exercised.
- Actual microphone and end-user audio-quality acceptance for the native service remains outstanding.
- Dedicated compute or an approved managed Kokoro endpoint needs a budget/data-processing decision, followed by a measured latency and audio-quality check before production activation. No provider purchase or new server was authorized by the benchmark approval.

Temporary benchmark containers stopped and their image/model files were removed. The live A2Z app remained healthy (`/health` 200/ok); app routing and environment were not changed. The project has only the existing e2-medium instance, so no spare speech host was found.

## Zero-additional-hosting Mac follow-up

The caller set the hosting budget to zero and asked about local speech. The official PyTorch CPU runtime was tested on the existing four-core Intel Mac. Real uncached localhost HTTP calls took 1.349 s and 2.152 s for short phrases. A temporary encrypted SSH Unix-socket round trip through the VM returned two unseen synthetic phrases in 2.400 s and 2.068 s with valid WAV and no cache hit. No live app routing was changed. See `LOCAL-MAC-VOICE.md` for setup, measured limits, and remaining activation checks.
