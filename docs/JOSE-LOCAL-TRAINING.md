# Local voice and estimating reference pack

Jose uses an installed pretrained model for inference. The reference pack adds
selected notes to local prompts. It does not fine-tune model weights or train
on customer conversations.

## Local model

On this Mac, Ollama already lists `qwen2.5:7b`. Set
`JOSE_WORKER_OLLAMA_MODEL=qwen2.5:7b` for the local execution worker. Set
`JOSE_TRAINING=1` to enable reference retrieval. The private voice reasoning
configuration uses its own `localModel` setting and the same training flag.
Local inference checks the model through the loopback Ollama API before sending
messages. Remote models are refused.

## Estimating lessons

The six original lessons cover scope, quantity takeoff, unit costs, risk,
changes and estimate review. The retrieval code selects up to three relevant
lessons for each user request. The sources are public guidance.

- [DoD UFS 3-740-05 Construction Cost Estimating](https://www.wbdg.org/FFC/DOD/UFC/ufs_3_740_05_2026.pdf)
- [GAO Cost Estimating and Assessment Guide](https://www.gao.gov/products/gao-20-195g)

The guidance does not supply current prices or replace project specifications.
Do not treat example quantities or rates as quotes.

## Practice

1. Given a slab 20 ft by 15 ft by 0.5 ft, calculate the net volume. The result
   is 150 cubic feet or about 5.56 cubic yards before waste.
2. Given 10 labor hours at an assumed 40 dollars per hour and 600 dollars of
   materials, calculate the direct cost. It is 1,000 dollars before equipment,
   overhead, profit and taxes.
3. For a revised drawing, identify added and removed work separately. Ask for
   the revision and rate basis before estimating the change.
4. Review an estimate with no pricing date. Flag the missing basis and request
   current rates. Do not invent a contingency percentage.

## Mac speech recognition

The local Whisper service uses `base.en` on CPU and binds to
`127.0.0.1:8890`. Its private key and model live under
`~/.local/share/a2z-jose-stt`. The launch agent is
`com.a2z.jose.whisper`. The existing Kokoro service remains separate.
A private gateway still requires authenticated device and data classification
policy. Do not expose the loopback service or its key to browsers.

## Installed Mac services

Three user launch agents run on this Mac only.

| Service | Loopback port |
| --- | --- |
| Whisper | 8890 |
| Private voice worker | 8891 |
| Local execution and reference worker | 4317 |

The private voice worker uses the existing Kokoro service on port 8880.
It allows only the configured Mac device. No EstimatorPC worker is configured.
The execution worker uses the installed Qwen model with reference retrieval
enabled. It has no Desk credentials or remote listener.

Private files are under `~/.local/share/a2z-jose-stt` and
`~/.local/share/a2z-jose-learning`. Keep their tokens private.
The launch agents use this repository at `~/a2z-jose-release`.

The production call page is not connected to these loopback services.
Connecting a local gateway requires authenticated device and data
classification policy. Do not point a remote service at its own localhost or
expose these ports publicly.

To stop the new services for this login session, run

```bash
launchctl bootout "gui/$(id -u)/com.a2z.jose.private-voice-mac"
launchctl bootout "gui/$(id -u)/com.a2z.jose.whisper"
launchctl bootout "gui/$(id -u)/com.a2z.jose.local-learning"
```

The existing Kokoro service is unaffected. The launch agents remain installed
and can start again at login.
