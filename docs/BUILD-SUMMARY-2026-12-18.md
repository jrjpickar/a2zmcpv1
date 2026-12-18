# Build summary 2026-12-18 (caveman)

Branch `local/prod-release`. Sits on `origin/main` (75254c9, PR #5). Three commits on top. Nothing pushed. Nothing deployed.

## What built

1. **Jose lost the job.** Bug: user pick job, then say "look up the drafted proposal". Jose search the sentence as job name. No match. Fix: back-talk ("the TI we just talked about") and bare words ("drafted proposal") no longer count as job name. Job in focus stay. Commit `dcda265`. File: `netlify/functions/lib/jose-desk-read.mjs`. Test: `test/jose-desk-referent.test.mjs`.

2. **Donut live reads.** Commit `4650539`.
   - New tool `ops_slack_channels`: allowlist from config. No Slack call.
   - `ops_slack_feed` now give `channelId`, `threadTs`, `replyCount`, `authorId`, `bot`.
   - `ops_conversations` events now give `id`, `outcome` (answered / missed / no_answer / voicemail), `durationSec`.
   - `ops_dispatch_jobs` now give `noSite` count. Job with no coords: `site: null`.
   - GHL 401 error now say which scope to check. No token shown.
   - Doc: `docs/DONUT-LIVE-READS.md`. Env list: `docs/ENV-CHECKLIST.md`.

3. **City 2D fallback.** Commit `38f9bbb` (made in another session, not by me). Map still work when WebGL off or lost. Test: `test/map-fallback.test.mjs`.

## Proof

- `node --test test/*.test.mjs` on Node 24: **557 tests, 557 pass, 0 fail, 0 cancelled.**
- Run on this branch, on top of main. Local only.
- NOT checked: any live call. No `MCP_KEY` here. Real GHL `line` field not seen.

## Found in audit

- **GHL 401 = token scope.** VM token: conversations 200, users 401, phone numbers 401. Need scopes `users.readonly` and `phonenumbers.read` on the private integration. No redeploy for scope edit.
- **VM env.** Missing and fine: `MCP_KEY` (VM use `MCP_AUTH_TOKEN`), `MCP_TOKENS`, `A2Z_USERS`, `MCP_SEND`, `MCP_DESK_WRITE`, `A2Z_SLACK_TOKEN_KEY`, `EDGE_URL`. `DATA_MODE` empty = live. Keep `MCP_SEND` unset.
- **`A2Z_SLACK_CHANNELS`** go in `.env`. Pending container restart on VM.
- **Netlify env not yet checked.** Donut talk to MCP over network. Likely Netlify URL. Check there.
- **Box city picture (pastel boxes on grid)** came from Tailscale page. Zip (8) cannot draw it. NOT explained. Check version on VM and hard refresh.
- Sandbox server miss two voice files in its list. Sandbox only. Not fixed.

## Before deploy (Jesse)

1. Add GHL scopes. 2. Set `A2Z_SLACK_CHANNELS` (and `SLACK_BOT_TOKEN` already set) on Netlify. 3. Check Netlify env names. 4. Keep `MCP_SEND` off.

## How it ship

- Merge to `main` = CI test + VM auto-update (~2 min) + Netlify. **VM shared with LCP.** Watch it.
- Rollback: revert merge commit. Old VM image kept by updater. Netlify: redeploy previous deploy.
- Markdown-only commits skip CI deploy.

## Risks

- Event shape got new fields. Additive. Old fields same.
- 401 message text longer now. Donut must not match it word for word.
- City commit not reviewed by me. Tests pass.
