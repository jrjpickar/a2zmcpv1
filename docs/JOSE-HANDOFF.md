# Jose handoff: leads, change orders, conversation, voice

Branch: `local/jose-lead-and-co-intents` in `repos/a2zmcpv1-main`. Local only. Nothing pushed, no PR, no deploy, nothing run against the live Desk, Make, Slack or a real call.

## What Jose does now

**Leads.** "Create a new lead for 234 Test St, client is Art Vasquez" (with or without "Hey Jose") previews and, on an exact `confirm`, creates the opportunity through `create_opportunity`. Missing fields come back from the Desk as 422 `{missing_fields}` and Jose asks for them one natural question at a time. Duplicates, rebids and non-admin users are handled.

**Change orders and proposals.** Natural phrasing works without Desk vocabulary: "make this change order for me", "build the proposal", "put it together", "send me the proposal" all mean Generate CO or Generate Proposal. Jose never sends to the GC; that stays a Desk button. A missing job is asked for once and carried into the next turn. A draft followed by "make it" chains into generate.

**Desk flow knowledge.** Generate moves the GHL stage, Make builds the docx and posts it to Slack for review. The GHL pipelines that follow the Desk pipelines trigger Make. Jose explains the flow and the next step for a job on request. Read-back and confirm wording say this plainly and warn about fields that will be blank.

**Conversational replies.** Rewritten in plain spoken style. Voice read-backs are shorter than chat.

## Voice changes

- `netlify/functions/voice.mjs`: with `stream:true` a turn returns newline-delimited JSON events (`transcript`, `ack`, then `result` or `error`). Without it the response is unchanged. `ackFor()` gives a short "On it." / "Let me check." / "Let me pull that up." only for slow work, never for sends, explainers or refusals. The user directory loads at call start. Extraction has a timeout and falls back to pattern matching.
- `server/index.mjs`: the VM passes `application/x-ndjson` through unbuffered; everything else is still buffered.
- `public/voice.js`: reads the stream, shows the transcript at once, speaks the ack with Kokoro and waits for it before the answer, tells the mic worklet when audio is playing, and supports barge-in on both paths. Audio path: talking over Jose stops playback and starts a new turn. Browser-recognition path: an interruption is two or more words that are not noise and not an echo of what Jose is saying (`isInterruption` / `isEcho` in `public/voice-noise.mjs`).
- Write turns show Desk ms in the timings line.

## VM auto-update

`deploy/systemd/a2z-auto-update.timer` now runs every 2 minutes (`OnCalendar=*:0/2`) instead of 11 AM and 3 PM Pacific. A run with no new deploy is one small request to `/version.json`. If the CI image for a new commit is not ready, the run exits and the next one retries. The script, rollback and failed-commit logic are unchanged. The VM needs the new timer file: rerun `sudo deploy/setup-auto-update.sh` (keeps `.autoupdate.env`) or copy it and `systemctl daemon-reload`. Not applied to the VM.

## Browser-only transcription

Already supported by config, no code needed: set `VOICE_BROWSER_STT_APPROVED=1` and leave `VOICE_WHISPER_URL` and the Groq STT flag unset. Chrome's recognizer sends audio to Google, so this needs Jesse's approval for calls that can carry client data. Works in Chrome and Edge; unreliable in Firefox and Safari.

## Open items and decisions for Jesse

1. Approve (or not) browser speech, or pick a streaming STT provider. A voice socket on the VM adds nothing without a streaming STT provider; today the only VM socket is `/live` for dashboard mail.
2. Test a real call and read the STT ms shown on screen. Under about 500 ms, a streaming provider is not worth it.
3. Browser barge-in echo guard is a heuristic (70% of heard words are Jose's own words = echo). A one-word interruption like "stop" is ignored on purpose; the Interrupt button still works. Needs a real-call check.
4. Out of scope here: Desk-repo changes (single-hop preview that accepts the address, access-list cache) and merging storage round trips on Netlify.

## Checks

Run with deno (node is not installed here): `deno install` once, then `~/.local/bin/deno test -A --no-check --no-lock test/`. Remove any `deno.lock` it creates. Last full run: 296 passed, 0 failed.

## Fresh-chat prompt

> Read `docs/JOSE-HANDOFF.md` in `repos/a2zmcpv1-main` on branch `local/jose-lead-and-co-intents`. Follow `/Users/imac/Desktop/A2Z-Engineering/CLAUDE.md`: local only, caveman chat, no push, PR, merge or deploy without my explicit OK. Start with open item 1.
