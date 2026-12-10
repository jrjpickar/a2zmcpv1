# Jose server speech (Kokoro on the VM side)

Status: written and wired, NOT run against a real model yet. The Node side is tested with a fake speech service.

## Box size

The VM is 3.9 GB, 2 vCPU, 4 GB swap (checked 2026-12-09). `docker stats` showed about 350 MB across the four running containers,
with 2.9 GB available. The speech service fits at a 1.5 GB cap. CPU is the limit: the cores are shared with `a2z-mcp` and LCP,
so the service is capped at 1.5 cores. Re-check `docker stats` while a call is running.

## Setup (benchmark first, nothing else on the VM changes)

1. Copy this folder to the VM OUTSIDE the repo folder, for example `~/a2z-tts`. The VM auto-update replaces files in the repo folder.
   `docker-compose.yml` here is the standalone file. `docker-compose.snippet.yml` is only for merging into the main compose file.
2. Put the model files in `~/a2z-tts/models/`: `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin` (kokoro-onnx releases). Check their hashes.
3. `cd ~/a2z-tts && docker compose up -d --build`. Needs the shared network to exist (`docker network ls`, set `A2Z_NETWORK` if the name differs).
4. `./bench.sh` on the VM (it calls `127.0.0.1:8880`). Target: a 6-word piece back in under 0.5 s.

## Turning it on (later, only after the benchmark passes and the code is deployed)

In the `a2z-mcp` env: `VOICE_TTS_URL=http://a2z-tts:8880/`, `VOICE_TTS_KEY=...`, `VOICE_TTS_VOICE=am_michael`, `VOICE_TTS_STREAM=1`.
Leave `VOICE_KOKORO_VOICE` unset. The page and `/api/ask` must be served by the VM, because Netlify cannot reach the container network.
Recreate the container (`docker compose up -d --force-recreate a2z-mcp`). Roll back: unset `VOICE_TTS_STREAM` and recreate.
