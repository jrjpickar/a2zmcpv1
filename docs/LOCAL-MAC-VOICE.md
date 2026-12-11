# Local Mac voice — no additional hosting

## What runs where

Kokoro runs as a native CPU service on the existing Mac. It keeps the official Michael model loaded. Chrome performs microphone capture and audio playback. The VM continues to handle authenticated Slack sessions, reports, and Desk permissions.

For live calls, the VM reaches the Mac through an encrypted reverse SSH Unix-socket connection. There is no public speech port, paid TTS account, or extra VM. The Mac must remain awake, online, and running both the model service and private-link process. This is an availability requirement of using the Mac as the speech host.

## Measured on this Mac

Hardware: Intel i5-6500, four CPU cores, 32 GB RAM. The native runtime uses CPU only; this Mac did not expose supported PyTorch MPS acceleration.

- Full text-to-speech, warmed in process: approximately 0.9–1.5 seconds for the tested short phrases.
- Real uncached localhost HTTP: 1.349 seconds for “Cash is healthy.” and 2.152 seconds for “Your crew is fully assigned today.”
- Temporary VM-to-Mac SSH test: 2.400 and 2.068 seconds for two unseen synthetic phrases, producing 3.225 and 3.125 seconds of audio respectively. Both returned valid WAV, HTTP 200, and cache miss.

This is faster than real time for these samples, but it is not instantaneous and does not meet the earlier 750 ms gate. CPU load and phrase length affect latency. End-user microphone and listening acceptance remain required before calling the live workflow complete.

## Install and run on the Mac

From the repository root, using the existing Python 3.12:

```sh
bash deploy/tts/install-local-mac.sh
bash deploy/tts/run-local-mac.sh
```

Installation creates an isolated runtime under `~/.local/share/a2z-jose-voice`, installs the pinned Mac runtime and English language model, and downloads/checks the official model and Michael voice hashes. The service binds only `127.0.0.1:8880` and is ready only after loading/warm-up. No browser model download is needed when live calls use this service.

The install step needs internet once. Normal model inference runs offline. Keep the run process open; this package does not silently install a login agent or change sleep settings.

## Connect live calls — requires separate production approval

The completed benchmark did not change the live app environment or routing. The following is the prepared activation procedure, not a completed deployment:

1. Upload the app changes, including the private Unix-socket speech transport and `/run/a2z-voice` read-only compose mount, through the established deployment process.
2. On the VM, run `prepare-private-link-vm.sh` as the normal SSH user. It creates a restricted setgid directory and a tmpfiles rule. The inspected SSH UID is 1002 and app UID is 1000; the script derives the app group at runtime so its socket can be shared without making it public.
3. On the Mac, with the native service running, start:

```sh
python3 deploy/tts/connect-local-mac.py
```

The link uses the existing Google Cloud/IAP credentials and SSH key, enforces one local manager per runtime directory, checks local readiness, removes only its own stale socket, sets group access on that socket, sends keepalives, and retries dropped connections. The production reconnect lifecycle still needs validation before activation; only a temporary round-trip was tested.

4. Set the app's existing variables and recreate only the A2Z app container:

```dotenv
VOICE_TTS_URL=unix:/run/a2z-voice/native.sock
VOICE_TTS_STREAM=1
VOICE_TTS_VOICE=am_michael
```

If a `VOICE_TTS_KEY` is configured on the app, the Mac service's `TTS_KEY` must match. Do not paste keys into chat or logs. The Unix directory/socket is private even when no extra bearer key is used.

5. Open a fresh `/call-a2z` link after a hard-refresh. Leave **Use fast local voice** unchecked so Jose uses the native Michael service.

Private speech requests have an eight-second timeout within the existing turn deadline. Model-provider timeouts remain unchanged. Native audio work is ordered and bounded; missing speech leaves the text visible with an explicit error rather than switching to a different voice.

## Remaining activation checks

Verify socket permissions from the app container, reconnect after an intentional tunnel stop, service restart/warm-up, cancellation, Mac sleep/wake, and actual microphone/audio quality. No persistent service, login agent, live tunnel, or routing change has been installed by the benchmark work.
