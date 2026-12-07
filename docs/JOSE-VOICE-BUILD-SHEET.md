# Jose and Call Brain build sheet

Status as of 2026-12-04. Branch `local/jose-lead-and-co-intents` (`repos/a2zmcpv1-main`), two local commits on the baseline. Nothing here is pushed unless Jesse says so. Upload bundle: `a2z-jose-voice-update.zip` (24 files at repo paths).

## What is in this build

| Area | Change | Main files |
|---|---|---|
| Leads | "Create a new lead for ..." previews, then creates on exact `confirm`. Missing fields are asked one at a time. | `netlify/functions/lib/jose-desk.mjs` |
| Change orders, proposals | Natural phrasing maps to Generate CO and Generate Proposal. Jose never sends to the GC. | `jose-desk.mjs`, `jose-desk-read.mjs` |
| Conversation | Plain spoken replies. Shorter read-backs on voice. | `jose-desk*.mjs` |
| Voice streaming | `stream:true` returns NDJSON events: transcript, ack, then result or error. Non-stream is unchanged. | `netlify/functions/voice.mjs`, `server/index.mjs` |
| Voice client | Shows transcript at once, speaks a short ack, supports barge-in. | `public/voice.js`, `public/voice-noise.mjs` |
| Chrome hand-off | Non-Chrome browsers see an "Open in Chrome" (iOS) or "Copy link for Chrome" note. The link is only redeemed on Start. | `public/voice-browser.mjs`, `public/voice-launch.js`, `public/voice.css` |
| Auto-update | VM timer runs every 2 minutes instead of 11 AM and 3 PM Pacific. | `deploy/systemd/a2z-auto-update.timer` and scripts |

Checks: 298 tests passed, 0 failed, run with deno (`deno test -A --no-check --no-lock test/`). Typecheck of `server/index.mjs` and `voice.mjs` needs `@types/node` and could not run here.

## Where things run (important)

The Slack link opens `https://a2zmcpv1.netlify.app/voice.html`. Netlify redeems the link and runs `/api/voice`, so Netlify's environment is what counts for Call Brain. The VM only matters if it answers `/call-a2z` through Socket Mode (needs `SLACK_APP_TOKEN`) or runs its own voice route. Environment changes on either side take effect only after a Netlify redeploy or a VM `docker compose up -d --force-recreate a2z-mcp`. A restart or reboot of the VM does not reload `.env` unless the container is recreated.

## Environment variables

Set these on Netlify. The VM needs the same values if it also answers Slack.

| Variable | Value / format | Notes |
|---|---|---|
| `VOICE_ENABLED` | `1` | |
| `VOICE_ORIGIN` | `https://a2zmcpv1.netlify.app` | Exactly the origin in the link, no path |
| `VOICE_BROWSER_STT_APPROVED` | `1` | Approved by Jesse. Leave `VOICE_WHISPER_URL` and `VOICE_GROQ_STT_APPROVED` unset or 0. |
| `VOICE_APPROVED_REASONING` | `groq`, `gemini` or `openrouter` | Plus the matching key and model |
| `MCP_KEY`, `DASHBOARD_KEY` | 16+ characters each | |
| `SLACK_SIGNING_SECRET` | from the Slack app | Must match on every server that mints or redeems links |
| `VOICE_SLACK_APP_ID` | starts with `A` | Slack app Basic Information |
| `VOICE_SLACK_LINKS` | `{"TEAMID:MEMBERID":"<GHL user id>"}` on one line | One entry per caller |
| `GHL_MARKETPLACE_ALLOWED_USERS` | comma-separated GHL user IDs | Every ID in `VOICE_SLACK_LINKS` must be listed here |
| `GHL_APP_SHARED_SECRET` | any non-empty value | Only used for HighLevel custom-page logins |
| `GHL_SESSION_SECRET` | 32+ characters | `openssl rand -hex 32` |
| `GHL_MARKETPLACE_COMPANY_ID`, `GHL_LOCATION_ID` | real HighLevel IDs | |
| `VOICE_KOKORO_VOICE` | `af_heart` | Enables in-browser Kokoro voice |
| `VOICE_KOKORO_DTYPE` | `fp32` | Full-quality model. First load downloads about 325 MB, then cached. |
| `VOICE_KOKORO_DEVICE` | `auto` | Uses WebGPU when available, else CPU |
| `SLACK_ALLOWED_USERS` | comma-separated Slack member IDs | Separate from the above. Controls Slack JARVIS chat. |
| `SLACK_APP_TOKEN` | `xapp-...` | VM only. Needed only if the VM answers `/call-a2z`. |

## Deploy steps

1. Review the 24 changed files in the zip against the live repo. Live matched the local baseline for every changed file.
2. Extract the zip over the repo, commit, push and open a PR (Jesse's call).
3. Netlify: set the variables above, then Deploys > Trigger deploy > Deploy site.
4. VM, only if used: update `.env`, then `cd /home/ubuntu/a2z-mcp && docker compose up -d --force-recreate a2z-mcp`.
5. VM auto-update timer: rerun `sudo deploy/setup-auto-update.sh` (keeps `.autoupdate.env`) to move to the 2-minute schedule. Not applied yet.

## Verify after deploy

1. Run `/call-a2z` in Slack. Open the link in Chrome, press Start.
2. Expected: status "Connected", STT shown in ms, a spoken reply. No "not linked" or "expired" message.
3. Voice quality: hard refresh (Cmd+Shift+R) first, since the browser caches the old settings. Listen for the thin "mosquito" sound. It points to the small CPU model.
4. Try a barge-in: talk over Jose and confirm it stops and takes the new turn.
5. Ask for a new lead and a change order. Confirm previews appear and nothing is created without `confirm`.

## Troubleshooting

| Symptom | Cause |
|---|---|
| "This Slack account is not linked to an authorized A2Z account." | Slack key or app ID wrong in `VOICE_SLACK_LINKS` or `VOICE_SLACK_APP_ID`, or the GHL user is missing from `GHL_MARKETPLACE_ALLOWED_USERS`, or a GHL company, location or secret variable is missing |
| "Voice session expired or ended. Reconnect to continue." right after Start | The server that redeems the link has a different env from the one that minted it. Check the Network tab: which host answers `/api/voice`, and the `action` in the payload. |
| "This Slack link has already been used." | Link opened twice. Run `/call-a2z` again. |
| "This command expired." | Link older than 2 minutes |
| Thin, buzzy voice | Kokoro is on the CPU q8 model. Set `VOICE_KOKORO_DTYPE=fp32` and check WebGPU in Chrome. |
| Env change has no effect | Netlify needs a redeploy. The VM needs `--force-recreate`. |

## Open items

1. Real-call check of browser barge-in. The echo guard ignores one-word interruptions on purpose. The Interrupt button still works.
2. Read the STT ms on a real call. Under about 500 ms, a streaming provider is not worth adding.
3. Confirm whether the VM answers `/call-a2z` or Netlify does, and remove the unused path.
4. Kokoro quality on the target machines. Confirm WebGPU, or accept the CPU model.
5. Out of scope here: Desk repo changes (single-hop preview that accepts the address, access-list cache) and merging storage round trips on Netlify.
