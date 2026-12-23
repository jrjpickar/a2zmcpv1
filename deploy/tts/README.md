# Native Kokoro speech for Jose

This is a dedicated native CPU speech service. The model and Michael voice remain loaded. The browser receives ordered WAV pieces and performs playback only. Browser GPU synthesis is disabled after a reproduced whine regression.

For the zero-additional-hosting Mac path, see [Local Mac voice](../../docs/LOCAL-MAC-VOICE.md). The VM-only CPU allocation failed the latency gate and is not an activation recommendation.

## Runtime contract

- One CPU inference at a time; one loaded model and an audio cache capped at 32 entries / 8 MB.
- At most two requests wait behind an inference. Waiting is capped at three seconds. Excess work receives 503 rather than an unbounded delay.
- Disconnected queued requests are skipped. A canceled inference retains its serialization lock until native computation actually finishes.
- Readiness succeeds only after model loading and warm-up. Docker restart policy covers process failures; health reports readiness.
- Native output must be finite, mono, 24 kHz PCM with valid amplitude. Invalid output is rejected rather than filtered.
- The app sends each model sentence to speech as soon as it arrives and shows completed text while remaining audio is synthesized. Server speech failure is reported; it does not silently switch speakers or replay a partial answer.
- No raw transcript or business-data access logs. The MCP app, the call page and paired Donut computers call this private service. See [the office voice](../../docs/TAILNET-VOICE.md).
- Requests over 8 KB, and requests from the public internet through Tailscale Funnel, are refused before they are read.

## Resource limits and verification gate

The inspected VM has 2 vCPUs, about 3.9 GB RAM, and about 3 GB available before the test. Both the benchmark and service use a 1 CPU / 1.5 GB memory cap, no swap growth, a read-only root, and a writable 128 MB temporary filesystem. The model uses one CPU inference thread and disables idle spinning.

`benchmark.py` checks uncached HTTP synthesis. Activation requires all six short samples to be uncached, their p95 at or below 750 ms, and generation of a longer sample faster than playback duration. Cache hits cannot qualify the gate. Run it once on a freshly warmed service; a rerun with cached phrases requires restarting that test service first.

Local Mac measurements did not meet the speed gate. VM measurements must establish whether this host is sufficient. Do not treat unit tests or cache-hit timing as proof of uncached performance.

## Model assets

```sh
python3 fetch-models.py models
```

This downloads the fixed upstream `model-files-v1.0` release and checks the model and voice-file SHA256 values before installation. Large model files are not included in the code ZIP or container image.

## Isolated target-host benchmark

Build the image from this folder, then run the supplied runner in an isolated container. The approved VM test uses this exact cap and publishes no port:

```sh
docker build -t a2z-tts:benchmark .
docker run --rm --cpus=1 --memory=1536m --memory-swap=1536m --pids-limit=96   --network=none --read-only --tmpfs /tmp:rw,exec,size=128m,mode=1777   --security-opt no-new-privileges --cap-drop ALL   --mount type=bind,src="$PWD/models",dst=/models,readonly   --entrypoint sh a2z-tts:benchmark /app/run-benchmark.sh
```

The runner executes service tests, starts and warms the model, runs the uncached HTTP latency gate, stops the service, and exits nonzero on failure. It does not change the MCP app's environment or call routing.

## Permanent installation — only after the gate passes and deployment is authorized

1. Keep this service outside the app updater's swapped directory, for example `~/a2z-tts`. Copy this folder there and fetch/verify its model assets.
2. Match `A2Z_NETWORK` in this folder's compose environment to the private Docker network used by `a2z-mcp` (the default template is `a2z-mcp_default`). Use the same `VOICE_TTS_KEY` value for the speech service and MCP app when authentication is configured.
3. Build and start with `docker compose up -d --build`. Port 8880 is loopback-only for operator checks. The MCP app reaches `http://a2z-tts:8880/` over its private network.
4. Confirm `/health` is ready and run the uncached gate on this fresh service before routing live calls.
5. Populate the app's existing speech settings:

```dotenv
VOICE_TTS_URL=http://a2z-tts:8880/
VOICE_TTS_STREAM=1
VOICE_TTS_VOICE=am_michael
VOICE_TTS_KEY=<same private key as the speech service>
```

These settings already exist in the code. No external TTS vendor is introduced. `VOICE_KOKORO_VOICE` may remain configured; server streaming takes precedence. Keep browser device/dtype at `wasm`/`q8`; GPU is blocked by the code as well.

6. Recreate only the A2Z app container through the established deployment process so its environment takes effect. The existing updater preserves `.env`; it may replace tracked compose files, which is why speech is kept outside that directory.
7. Hard-refresh, open a fresh `/call-a2z` link, leave **Use fast local voice** unchecked, and verify actual call timing and audio quality. A service outage leaves the text reply visible with an explicit voice-unavailable message.

The live benchmark authorizes testing only. It does not authorize installing the persistent service or changing live app routing.

## Development checks

```sh
python -m unittest -v test_service
node --test test/voice-server-tts.test.mjs test/voice-playback.test.mjs
```

Run Python tests from this folder with `requirements.txt` installed. Run Node tests from the repository root.
