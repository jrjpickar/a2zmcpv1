# Speech-to-text for Call Jose

Turns one short voice clip into text on our VM. It knows nothing about the caller. Sign-in, permissions, mail and answers stay on Netlify.

```
browser in HighLevel -> Netlify /api/ask (session check) -> Cloudflare Access -> named tunnel -> this service
```

The browser never gets this address or its keys. If this service is slow, full or down, Netlify uses Groq (only with `VOICE_GROQ_STT_APPROVED=1`), then the page uses the browser's recognition, then typing.

**Status: failed the speed test on the current VM. Not installed.** Use Groq (`VOICE_GROQ_STT_APPROVED=1`) and leave `VOICE_WHISPER_URL` empty. Test again only on a bigger VM.

Measured 2026-12-21 on the `e2-medium`, 5 second clips, 1.5 CPU and 1 GB cap:

| Model | p50 | p95 (limit 1500 ms) | Key words heard (need 90%) | Result |
| --- | --- | --- | --- | --- |
| `base.en` | 3203 ms | 5460 ms | 14 of 15 | too slow |
| `tiny.en` | 1240 ms | 1401 ms | 12 of 15, missed Peachtree, Harbor Plaza, Roswell | not accurate enough |

The MCP app's health check stayed at a 2 ms median in both runs, 5 ms at worst during them.

## What it does

- `POST /v1/audio/transcriptions`: a multipart form with one `file`, and `Authorization: Bearer <STT_KEY>`. Answers `{"text": "..."}`.
- Accepts 16 kHz mono 16-bit WAV, 0.1 to 12 seconds. Anything else gets 400, 411, 413 or 415 before the model runs.
- One job at a time and two waiting, for up to 1 second. After that, 503.
- `GET /health`: 200 when the model is loaded, 503 before.
- No audio or words are logged or written to disk. A failure logs the error type only.
- It will not start without an `STT_KEY` of 32 characters or more.
- Limits: 1.5 CPU at low priority, 1 GB memory, no swap, read-only disk, no Linux capabilities. Its network has no internet and cannot reach `a2z-mcp`.

## 1. Speed test on the VM (needs approval)

The VM is an `e2-medium`: 2 shared CPUs and 4 GB. It failed this test and the text-to-speech one. These steps are for a bigger VM.

On a Mac, make the clips. They use computer voices and invented names:

```bash
./make-samples.sh
```

Copy this folder to `~/a2z-stt` on the VM, outside the `a2z-mcp` folder. Then, on the VM:

```bash
python3 fetch-models.py base.en
```

```bash
./bench.sh base.en
```

It takes about 2 minutes after the build. It passes when:

- p95 is 1500 ms or less for 5 second clips, over 25 requests
- at least 9 of 10 names, streets and key words are heard
- the MCP app's health times "during" stay close to "before" (read this one yourself)

If `base.en` is too slow, try `tiny.en`; it is less accurate. If it is fast but misses names, try `small.en`; it is about 3 times larger. The clips are clean, so a pass still needs a real call.

Remove the test image: `docker image rm a2z-stt:benchmark`. Delete `~/a2z-stt` only if you will not install it.

**If it fails,** use Groq Whisper: set `VOICE_GROQ_STT_APPROVED=1` and leave `VOICE_WHISPER_URL` empty. No other change is needed.

## 2. Install (only after a pass, and approval)

1. In `~/a2z-stt`, create `.env` with mode 600: `STT_KEY` (from `openssl rand -hex 32`), `STT_MODEL` if not `base.en`, and later `STT_TUNNEL_TOKEN` and `CLOUDFLARED_IMAGE`.
2. Start it: `docker compose up -d --build`. Check: `docker inspect -f '{{.State.Health.Status}}' a2z-stt` says `healthy`.

Undo: `docker compose --profile tunnel down`, then delete `~/a2z-stt`.

## 3. Named Cloudflare tunnel and Access (needs approval)

A named tunnel keeps one address. Quick Tunnel (`trycloudflare.com`) names change, so do not use one. **Do the Access steps before the route,** so the address is never open.

1. Zero Trust > Access controls > Service credentials > Service Tokens: create `a2z-stt-netlify`. Save the ID and secret once. Note its expiry date: speech falls back when it expires.
2. Access controls > Applications: add a self-hosted application for the full host name, for example `speech.<our domain>`. Add one policy with action **Service Auth** and Include > Service Token > `a2z-stt-netlify`. Add no Allow policy.
3. Networking > Tunnels: create a new tunnel `a2z-stt`. Do not reuse another tunnel. Put its token in `.env` as `STT_TUNNEL_TOKEN`, and a fixed `cloudflare/cloudflared` release in `CLOUDFLARED_IMAGE`.
4. On the VM: `docker compose --profile tunnel up -d`. The tunnel uses IPv6, because the VM has no IPv4 egress.
5. In the tunnel, add one published application: the same host name, service `http://a2z-stt:8890`. Add no other route.
6. Check from any computer. Without the token this must be refused (401 or 403, or a sign-in redirect):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://speech.example.com/health
```

Undo: remove the published application, stop the tunnel (`docker compose stop tunnel`), then delete the tunnel, the Access application and the service token.

## 4. Netlify

| Name | Value |
| --- | --- |
| `VOICE_WHISPER_URL` | `https://<host name>/v1/audio/transcriptions` |
| `VOICE_WHISPER_KEY` | same as `STT_KEY` |
| `VOICE_WHISPER_ACCESS_CLIENT_ID`, `VOICE_WHISPER_ACCESS_CLIENT_SECRET` | the service token |
| `VOICE_WHISPER_TIMEOUT_MS` | optional, 3500 |

Mark the key, ID and secret as secret, for Functions only. Redeploy. On a call, the line under the answer shows `STT <n> ms (A2Z server)`, or `(Groq)` when it fell back.

Undo: delete `VOICE_WHISPER_URL` and redeploy.

## Tests

```bash
python3 -m unittest test_service
```

These need Python 3.12 only. They use a stand-in for the model.
