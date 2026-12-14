# Build status, 2026-12-14 (caveman)

Branch: `local/jose-desk-routing-fix`. Worktree: `work/jose-routing-wt`. Base: `local/integration-all`.
Local only. No commit. No push. No deploy.
Tests: 452 pass, 0 fail (full suite). Not tried on live Desk. Not tried in real browser.

## Done

### 1. Jose Desk routing
- Bug: "what's next on <job ID>" and "<company>" went to mailbox.
- Cause: `deskRequest()` only knew address, Desk words, "status of". Bare ID or company matched none. Fell to model. Model picked mailbox.
- Fix: `jose-desk-read.mjs`. "what's next on/for/with X" now Desk read. Long letter+digit token = job ID.
- Still email: explicit email words, inbox. Still not Desk: calendar, today, schedule.
- Answer: Desk stage + next step. Many matches: ask which. Pick number keeps "what's next". No match, Desk down, unknown stage: each own words.

### 2. Identity "shared key is not a person"
- Not a dropped login. Browser used shared dashboard key only. Rule is on purpose once users exist.
- Fix: refusal now carries `signIn` action. UI shows "Sign in as yourself" button.
- Button needs `A2Z_SIGNIN_URL` (https only). No URL: text says go to HighLevel page or Slack link.
- Auth checks not weakened.

### 3. Alert scheduler diagnostic
- Bug: zero enabled rules showed "Setup needed".
- Fix: `schedulerStatus()` in `alerts.mjs`. Zero rules + scheduler running = `idle` (Idle badge, counts healthy).
- Still bad: last run error, run older than 35 min, settings unreadable. Still setup: alerts off, no run yet.
- Alert rules and notifications: untouched. Ledger: untouched.

### 4. DONUT_KEY (owner key, read + write)
- Set env `DONUT_KEY` = 32 to 128 hex chars. Not hex = key off.
- Acts as Desk operator in `ESTIMATING_DASHBOARD_USER_ID`. Set that to your own HighLevel ID.
- Opens: full dashboard admin view (Netlify and VM server login), Call Jose (prepare, start, turns).
- Not like shared key: counts as a person.
- Desk write follows operator `deskAdmin` flag in directory.
- Can edit users only if operator is named directory person.
- Call ends if key rotated or operator deactivated.
- Key value never stored, never logged.

### 5. DONUT_KEY on Slack
- Slack admin link for owner (Slack user whose directory person has ghlUserId = `ESTIMATING_DASHBOARD_USER_ID`) signs in as owner. Call Jose works from that admin view.
- Other Slack admins: same as before, dashboard-key session.
- Admin page unlock accepts DONUT_KEY too. Owner cookie signed with derived key. Dashboard-key cookie can not pass as owner. Rotate key: old owner sessions die.
- Slack worker still uses DASHBOARD_KEY and names the sender. It never sends DONUT_KEY. Reason: DONUT_KEY would make every Slack user the owner.
- Typing the key in Slack does nothing. Just text. Do not paste the key in Slack.
- Bug found and fixed: Call Jose `prepare` step refused owner key.

## Files changed
- `netlify/functions/lib/jose-desk-read.mjs` routing, next step
- `netlify/functions/jarvis.mjs`, `lib/users.mjs` sign-in action, owner identity
- `netlify/functions/lib/alerts.mjs`, `diagnostics.mjs` scheduler status
- `netlify/functions/lib/dashboard-auth.mjs` DONUT_KEY, owner cookie
- `netlify/functions/lib/admin-session.mjs`, `admin-session.mjs` Slack link + unlock
- `netlify/functions/voice.mjs` owner call session
- `netlify/functions/behavior.mjs` user edit rule
- `server/index.mjs` VM login for owner key
- `public/app.js` Idle badge, sign-in button
- `docs/ENV-CHECKLIST.md` new env vars
- Tests: `jose-desk-next`, `alert-scheduler-status`, `donut-key`

### 6. DONUT_KEY on /mcp
- DONUT_KEY as Bearer on `/mcp`: all tools, Jose Desk tools act as `ESTIMATING_DASHBOARD_USER_ID`.
- Directory rules still apply: operator must be active; Desk write needs `deskAdmin` and `MCP_DESK_WRITE=on`.
- `MCP_KEY` unchanged. Still no Desk once users exist.
- VM: put `DONUT_KEY` in the VM `.env`, restart container.

### 7. Donut parity: the whole admin view through MCP
- Branch `donut-full-mcp-parity` (local, not pushed). New file `netlify/functions/lib/donut-mcp.mjs`; wired in `lib/actions.mjs` and `mcp.mjs`.
- Owner-only: `scopesFor` marks the `DONUT_KEY` bearer with an owner flag. Tools marked `ownerOnly` are hidden from `MCP_KEY` and `MCP_TOKENS` callers and check the flag again when they run. Scope `owner:admin` is not a token scope.
- Reads: `donut_access`, `donut_dashboard_metrics`, `donut_diagnostics`, `donut_alerts_read`, `donut_behavior_read`, `donut_users_read`, `donut_jarvis_memory_read`, `donut_jarvis_instructions_read`, `donut_jarvis_diagnostics`, `donut_jose_runtime_status`, `donut_mail_filters_read`, `donut_mail_stats`, `donut_mail_summary`, `donut_intel_read`, `donut_sandbox_log`, and `brain_snapshot`.
- `brain_snapshot` is a read-only composite: operating state (30-day KPIs and open alerts), Jose memory (playbook, lessons, company memory, bots) and the Call Brain (voice rules and custom instructions). Each section has its own status; a failed section says unavailable and carries no data.
- Writes: `donut_admin_preview` then `donut_admin_confirm` (hash, idempotency key, `userConfirmed`). Actions: behavior_save (incl. users, rollback), instructions_save, alerts_save/test/check, mail_filters_save, jarvis_memory (all memory actions), intel (all ops except deep research and knowledge.sync), sandbox (validate, run).
- Reads and writes call the real endpoint handlers in process with the owner key, so validation and limits are the admin view's own.
- Guards: writes need `MCP_DESK_WRITE=on`, an active operator and `deskAdmin`; a repeated idempotency key returns the first result; a record that changed since the preview asks again; every confirm is written to the Intel audit log as `donut:<operator>`.
- Secrets: key-like fields are hidden, configured secret values are masked out of every result, webhook URLs show the host only.
- Not through MCP (stay in the admin view): deep research and knowledge.sync (need the VM worker dispatcher), Jose runtime commands (POST), JARVIS chat, voice, Slack, sign-in.
- Tests: `test/donut-mcp.test.mjs` (new), `donut-key` and `mcp-scopes` updated for the owner-only tools.

## Merge fix (after failed Netlify build)
- First zip overwrote two newer changes already on main. Build failed 4 tests.
- `jose-desk-read.mjs` lost Jose grounding branch edits (3 tests). `server/index.mjs` + `test/server.test.mjs` lost voice-endpoint asset fix (1 test).
- Now merged. This zip has both. 463 pass, 0 fail, same 463 tests as Netlify.
- Also in zip now: `jose-desk.mjs`, `voice/brain.mjs`, `test/jose-grounding.test.mjs` from the grounding branch.

## Not done / still to check
- Real Desk: try "what's next on <job ID>" and company name on live Proposal Sent job.
- Real browser: Idle badge, sign-in button, owner login on VM.
- Real Slack: owner admin link, then Call Jose from that view.
- Real `/mcp` client: try DONUT_KEY as Bearer on the VM after `.env` update and restart.
- `dist/sandbox.html` and sandbox fixture still say old "setup" wording.
- `repos/a2zmcpv1-main` lacks multi-user code. This work must merge forward from the new branch.
- Set `A2Z_SIGNIN_URL` if you want the button to link.
- Anyone with DONUT_KEY gets admin + Desk write. Treat as password. Never put in Slack, chat, git.

## Env to set
| Var | Where | Note |
|---|---|---|
| `DONUT_KEY` | dashboard deploy only | hex, 32 to 128 chars. Dashboard redeems the Slack link. Worker does not need it |
| `ESTIMATING_DASHBOARD_USER_ID` | dashboard deploy | your HighLevel user ID |
| `A2Z_SIGNIN_URL` | dashboard | optional, https |
