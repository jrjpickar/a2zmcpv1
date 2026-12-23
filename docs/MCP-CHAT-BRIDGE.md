# Jose in Claude and ChatGPT (MCP chat bridge)

Branch `local/mcp-chat-bridge`, worktree `work/mcp-chat-bridge-wt`. Local only. Nothing pushed, merged or deployed, nothing run against the live Desk, Make, GHL or a real chat client.

Backup for Call A2Z and browser speech. Claude and ChatGPT (voice or text) call the same `/mcp` endpoint. Their own speech does the listening and talking.

## What Jose can do over MCP

| Jose capability | MCP tool | Needs |
|---|---|---|
| What can I do, Desk flow, rules | `jose_capabilities` | Desk or edge configured |
| Job status, dates, proposal, cost sheet, estimate, takeoff, COs, lists | `jose_desk_read` | `ESTIMATING_URL`, `ESTIMATING_ACTION_KEY`, scope `desk:read` |
| Find a job by address or name, awarded jobs | `jose_find_jobs` | `EDGE_URL`, `EDGE_KEY`, `desk:read` |
| Read texts | `jose_read_texts` | edge + `MCP_MAIL_TOKEN`, `mail:read`; an admin-made person key also needs `ops:conv:read` |
| New lead, draft CO, describe CO, start estimate, fill cost sheet, generate proposal or CO, move stage | `jose_desk_preview` then `jose_desk_confirm` | `MCP_DESK_WRITE=on`, scope `desk:write` |
| Email read and draft, dispatch, KPIs, runway, core data | existing tools (`email_*`, `a2z_mail_*`, `a2z_operating_report`, `core_*`) | unchanged |
| Write or change an email | `email_compose` `{ instruction, replyToId?, draft?, to?, subject? }` returns `{ to, cc, subject, body, model }` | `GROQ_API_KEY`, `MCP_MAIL_TOKEN`, `mail:read` |
| Sum up one email | `email_summarize` `{ id }` returns `{ summary, actions, deadline }` (`partial: true` when the email was too long to read in full) | same |
| Dashboard | `a2z_operating_report` renders the dashboard widget | see below |

Email drafts: `email_compose` and `email_summarize` save nothing. They read only the caller's own mailbox, and the text goes to Groq like the mail summary. An email being answered cannot add a recipient. In `jose_chat` the user asks for an email, sees the draft, changes it in plain words, then says "save it". Send the same `conversationId` each time; the open draft is held for 30 minutes. `jose_chat` stays read only: the replies carry `emailDraft`, and on "save it" also `suggestedTool` and `suggestedArgs` for the client to call. The dashboard chat and Slack DMs use the same flow and save the draft themselves. Nothing is ever sent.

Shared memory: Donut and Jose use one memory (`lib/shared-memory.mjs`, on the fact store in `lib/intel/memory.mjs`).

- Tools: `memory_search` `{ query, limit? }`, `memory_add` `{ text, kind?, scope, source? }`, `memory_remove` `{ id }`.
- `me` is private to one person. The person comes from the key. `team` is read by every active person.
- `memory:read` (every role) lets a person read team items and read and write their own. `memory:team` (administrators and the owner) lets them write team items. A team item is removed by the person who wrote it, or by the owner.
- A key that names no person (`MCP_KEY`) has no `me`; it is refused.
- Text that looks like a password, key, card or ID number is refused. Email and message bodies are never stored by themselves.
- `jose_chat`, the dashboard chat and Slack read it as untrusted data. `jose_chat` stays read only: "remember ..." returns `suggestedTool: memory_add` with `suggestedArgs`. An answer that used an item ends with "From memory: ...".
- Notes saved with "remember:" in Slack or the dashboard show up as `me` items too.

Saved routines: when one person asks `jose_chat` the same kind of question a second time, Jose plans a small program once and answers from it after that, with fresh data and no model call. It covers free-form questions only; job lookups already need no model.

- A program is data, not code: up to three tools from a fixed read-only list (`CATALOG` in `lib/jose-routines.mjs`), typed arguments, and a text template. It cannot write, send, or call another tool.
- It belongs to one person (own key, or the owner key; a shared key has none). Their current scopes and mailbox are checked on every run.
- Periods stay relative and are worked out each time. "This month" and "last month" are two routines. The answer names the saved question.
- Unclear wording, a fixed date, a "why" question, a failed run or lost access goes the normal way. Three failed runs in a row drop the routine.
- Kept: a hash of a question asked once; for a routine, the question, the program and counts. Never an answer. When a routine is built, Groq sees the question and the field names, not the values.
- "List my routines", "forget routine 2" and "forget all my routines" manage them. Limit 30 per person.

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

## `jose_chat`: talk to Jose in plain words

One tool, `jose_chat`, takes `message` (1 to 2000 chars) and optional `conversationId` and `jobId` (64 chars max, no other free text) and returns `{reply, conversationId, pending: false, ...}`. Scope `desk:read`, same identity rules as the other Jose tools. Marked `readOnlyHint: true`.

How the reply is made: the same path a Call A2Z turn takes, run in process and synchronously. `routeTurn` (capability questions, awarded lists, text checks), then `deskRequest` and `readDeskGuarded` (Desk reads, job search fallback), then `askVoice` (the approved reasoning provider answering from the operating report, no tools). No new provider or cost. `jose-relay` is a command channel for the runtime worker, not a reply channel, so it is not used and there is no pending state.

Read only, enforced on the server: `lib/jose-chat.mjs` never calls a Desk write. Its only Desk request is `read_job`. A message that asks to change something (lead, change order, estimate, cost sheet, proposal, stage), a bare "confirm", an email draft or a send gets a plain-words read-back with `writeRefused: true` and the instruction to use `jose_desk_preview`, then `jose_desk_confirm` after the user says confirm. A test checks the module source and the Desk requests.

Limits: reply 8000 chars (`truncated` says so), 25 s per message (then an error, never an invented reply), 20 messages per minute per token (in memory, per server instance), input over 2000 chars rejected. Errors are sanitized. Logs hold tool, status and duration only. Jose keeps no history between messages: put needed context in the message or pass `jobId`. Free-form questions need an approved reasoning provider and `MCP_KEY`; without them only Desk questions and capability questions answer. Phrases the Desk router does not recognize (for example "status of X" without a Desk word or "what's the status of") fall through to the report model, same as on Call A2Z.

Connect: as above. After deploy, reconnect so tools refresh. Donut caches tool lists for 5 minutes and finds the tool by name; `BOT_TOOL=jose_chat` pins it.

Not verified: no live Desk, no real reasoning provider, no real Claude, ChatGPT or Donut connection. The rate limit is per instance, not global.

## Changes

New: `lib/jose-mcp.mjs`, `lib/dashboard-widget.mjs`, `test/mcp-jose.test.mjs`. Edited: `mcp.mjs` (resources, instructions, per person token), `lib/actions.mjs` (scope `desk:read`, tool `_meta`), `lib/intel/tools.mjs` (JARVIS ignores `chatOnly` tools), `test/mcp-scopes.test.mjs` (the old rule "no writes on MCP" now allows only the gated Jose pair).

## Not verified

No real Claude or ChatGPT connection, no widget render in either host, no live Desk call. Voice quality is each app's own. Open: per token roles beyond `deskAdmin`, jose memory and Slack are not exposed, OAuth for ChatGPT.

Tests: `deno test -A --no-check --no-lock test/`: 398 pass, 7 fail (`report-cache`, same 7 the multi-user session reports on baseline).
