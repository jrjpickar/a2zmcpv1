# Jose in Claude and ChatGPT (MCP chat bridge)

Branch `local/mcp-chat-bridge`, worktree `work/mcp-chat-bridge-wt`. Local only. Nothing pushed, merged or deployed, nothing run against the live Desk, Make, GHL or a real chat client.

Backup for Call A2Z and browser speech. Claude and ChatGPT (voice or text) call the same `/mcp` endpoint. Their own speech does the listening and talking.

## What Jose can do over MCP

| Jose capability | MCP tool | Needs |
|---|---|---|
| What can I do, Desk flow, rules | `jose_capabilities` | Desk or edge configured |
| Job status, dates, proposal, cost sheet, estimate, takeoff, COs, lists | `jose_desk_read` | `ESTIMATING_URL`, `ESTIMATING_ACTION_KEY`, scope `desk:read` |
| Find a job by address or name, awarded jobs | `jose_find_jobs` | `EDGE_URL`, `EDGE_KEY`, `desk:read` |
| Read texts | `jose_read_texts` | edge + `MCP_MAIL_TOKEN`, `mail:read` |
| New lead, draft CO, describe CO, start estimate, fill cost sheet, generate proposal or CO, move stage | `jose_desk_preview` then `jose_desk_confirm` | `MCP_DESK_WRITE=on`, scope `desk:write` |
| Email read and draft, dispatch, KPIs, runway, core data | existing tools (`email_*`, `a2z_mail_*`, `a2z_operating_report`, `core_*`) | unchanged |
| Dashboard | `a2z_operating_report` renders the dashboard widget | see below |

Writes keep Jose's contract: dry run with the Desk, read back, user says confirm, then replay with the Desk hash and idempotency key. A 409 returns a new preview. A 5xx says to check the Desk. `userConfirmed: true` is required. Nothing sends to a GC, texts or emails. The instructions the server returns at `initialize` tell the chat model these rules.

## Dashboard in both

`a2z_operating_report` carries `_meta.ui.resourceUri` (MCP Apps, Claude) and `_meta["openai/outputTemplate"]` (ChatGPT). `resources/read` serves one self contained page under both URIs (`text/html;profile=mcp-app` and `text/html+skybridge`). It renders funnel, won sales by pipeline, workforce, runway and system health, has a range picker and Refresh (calls the tool through the host), and "Open full dashboard" when `DASHBOARD_URL` is an https URL. It makes no network requests of its own. Hosts that do not render widgets still get the JSON.

## Identity (matches the multi-user rollout rules)

- Empty user directory: the configured operator `ESTIMATING_DASHBOARD_USER_ID` acts, as the dashboard key does today.
- Directory has users: each token in `MCP_TOKENS` needs `"ghlUserId": "<person>"`. That person must be active. Writes need `deskAdmin`. The shared `MCP_KEY` has no Desk access unless `A2Z_LEGACY_SHARED_KEY=1`, and then only as an operator who is in the directory.
- Uses `loadDirectory`/`userByGhl` from `lib/users.mjs` as it is on this base. It does not touch `users.mjs`, so it merges with `local/multi-user-rollout` without conflict.

Example token entry: `{ "name": "ada-chatgpt", "sha256": "<sha256 of the token>", "scopes": ["report:read","desk:read","desk:write","mail:read"], "ghlUserId": "<HL id>" }`

## Connect

- Claude: add a custom connector with the `/mcp` URL and the bearer token (header). The widget shows in chat.
- ChatGPT: custom connectors in developer mode. ChatGPT cannot send a custom Authorization header from its UI as far as I know, so use `MCP_URL_TOKEN=on` and the `https://<host>/mcp/<token>` form (server already supports it), or put OAuth in front. Not verified in a real ChatGPT. Treat the URL as a secret.
- Reconnect the client after deploy to refresh tools.

## Changes

New: `lib/jose-mcp.mjs`, `lib/dashboard-widget.mjs`, `test/mcp-jose.test.mjs`. Edited: `mcp.mjs` (resources, instructions, per person token), `lib/actions.mjs` (scope `desk:read`, tool `_meta`), `lib/intel/tools.mjs` (JARVIS ignores `chatOnly` tools), `test/mcp-scopes.test.mjs` (the old rule "no writes on MCP" now allows only the gated Jose pair).

## Not verified

No real Claude or ChatGPT connection, no widget render in either host, no live Desk call. Voice quality is each app's own. Open: per token roles beyond `deskAdmin`, jose memory and Slack are not exposed, OAuth for ChatGPT.

Tests: `deno test -A --no-check --no-lock test/`: 398 pass, 7 fail (`report-cache`, same 7 the multi-user session reports on baseline).
