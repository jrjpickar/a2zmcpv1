# A2Z MCP env var checklist

Built 2026-12-07 from the live archive (`a2zmcpv1-main (12).zip`), which matches branch `local/jose-lead-and-co-intents` plus its working-tree edits. Names only, no values. Taken from what the code reads, `README.md`, `VOICE_ENV.example`, `deploy/JOSE.md` and `docker-compose.yml`.

Where it goes:
- **N** = Netlify, Production → Functions. Redeploy after a change.
- **VM** = VM `.env` read by `docker-compose.yml`. Recreate the container after a change: `docker compose up -d --force-recreate a2z-mcp`. A restart does not reload `.env`.
- **J** = the JOSE runtime's root-owned env file on the VM. Restart only JOSE.

The VM runs the same function code as Netlify, so anything a VM feature uses has to be set on both.

Keys: generate each one on its own with `openssl rand -hex 32`. 16 characters minimum. Never reuse one key for two purposes.

## 1. Core (dashboard down without these)

- [ ] `DASHBOARD_KEY` (N, VM): dashboard login.
- [ ] `MCP_KEY` (N): `/mcp` client bearer. Must be different from `DASHBOARD_KEY`.
- [ ] `MCP_AUTH_TOKEN` (VM): bearer for the standalone `/mcp` server.
- [ ] `A2Z_DATA_KEY`, then `A2Z_DATA_ENCRYPT` (N, VM, and J if used): encryption of saved data. Same key on all. Follow the order in [DATA-ENCRYPTION.md](DATA-ENCRYPTION.md); the order matters.
- [ ] `A2Z_DATA_KEYS_READ` (N, VM, J): only while changing that key.
- [ ] `DATA_MODE`: leave **unset** in production. `sample` shows fake numbers.

## 2. Source apps (city districts)

- [ ] `ESTIMATING_URL`, `DISPATCH_URL`, `LEDGER_URL` (N): https origin only.
- [ ] `ESTIMATING_EXPORT_KEY`, `DISPATCH_EXPORT_KEY`, `LEDGER_EXPORT_KEY` (N): each must equal that site's `METRICS_EXPORT_KEY`.
- [ ] `ESTIMATING_ACTION_KEY` (N, VM): must equal the Desk's `JARVIS_ACTION_KEY`. **Jose's lead, CO and proposal actions fail without it** ("Check ESTIMATING_URL and ESTIMATING_ACTION_KEY").
- [ ] `ESTIMATING_DASHBOARD_USER_ID` (N): optional. The Desk user that dashboard actions run as.
- [ ] `MCP_DESK_WRITE` (N, VM): set to `on` to list Jose's Desk writes (`jose_desk_preview`/`jose_desk_confirm`) and, for the owner key only, the admin writes (`donut_admin_preview`/`donut_admin_confirm`). Anything else leaves both pairs off and uncallable. Writes also need the operator to be an active Desk admin in the user directory, and every confirmed admin write is recorded in the Intel audit log.
- [ ] `JOSE_INTEL` (N, VM, optional): `1` lists `jose_investigate` and `jose_verify`, read-only system checks for administrators. Also needs `JOSE_INTEL_PROJECT`, the Donut project id. Anything else leaves both off.
- [ ] `DONUT_KEY` (N): optional owner key, read and write. 32 to 128 hex characters you choose (for example `openssl rand -hex 16` or `-hex 32`). Enter it where the dashboard asks for the access key to open the full admin view and Call Jose. It acts as the Desk operator named in `ESTIMATING_DASHBOARD_USER_ID`, so set that to your own HighLevel user ID. Not valid hex means the key is off. Also works as the bearer token for `/mcp` (all tools, plus the owner-only admin tools `donut_*` and `brain_snapshot`; Jose Desk and admin tools run as that operator, and the directory rules still apply). `MCP_KEY` and `MCP_TOKENS` callers never see the owner-only tools. Needs `DONUT_KEY` in the VM `.env` too. Rotate by changing the env var.
- [ ] `BRAIN_SNAPSHOT_USERS` (N): optional. The easier way is the **Brain snapshot** switch per person in Admin > People; both work. Comma-separated user directory uids (for example `u_abc123`). Each listed person's own key (admin-made `a2z_...` key, or an `MCP_TOKENS` entry whose user id is that uid) gets the read-only `brain_snapshot` tool and its `ui://a2z/brain.html` view. No other owner tool. Shared keys never get it. The person must be active in the user directory. Unset: the owner key and people switched on in People. People who are not administrators do not get Jose memory, bots or custom instructions. Needs `DONUT_KEY` set, because the snapshot reads the admin endpoints with it.
- [ ] `A2Z_SIGNIN_URL` (N): optional https URL (for example the HighLevel Custom Page). Jose shows it as a "Sign in as yourself" button when a shared-key browser session asks for Desk jobs. Without it the chat says where to sign in.
- [ ] `CASH_BALANCE_URL`, `CASH_BALANCE_TOKEN` (N): optional. Live cash tile.
- [ ] `MONTHLY_CASH_BURN_USD` (N): optional. Overrides the 90-day burn estimate.

## 3. HighLevel (GHL)

Data pull:
- [ ] `GHL_PIT_TOKEN` (N): location token with `opportunities.readonly`.
- [ ] `GHL_LOCATION_ID` (N).
- [ ] `GHL_PIT_TOKEN` scopes for Donut reads (N, J): `users.readonly` (ops_users, everyone's own-mailbox lookup, and assignee names in ops_conversations), `phonenumbers.read` (ops_conversation_lines), `conversations.readonly` and `conversations/message.readonly` (ops_conversations). `conversations.write` (ops_conversation_mark: read and unread). For contacts and tasks: `contacts.readonly` (search, one contact, its notes and tasks; sms_send uses it too), `locations/tasks.readonly` (ops_tasks_list without a contact), `contacts.write` (ops_task_save, ops_task_complete), `opportunities.readonly` (opportunities on ops_contact). A missing scope shows as HTTP 401.
- [ ] `DISPATCH_WRITE_TOKEN` (N): must equal the Dispatch board's `STATE_SYNC_TOKEN`. Lets `dispatch_book_confirm` post to its `/api/job-action`. Needs `DISPATCH_URL` and `MCP_SEND=on`. Without it the booking tools stay hidden.
- [ ] Contract upload portal: MCP uses `ESTIMATING_URL` and `ESTIMATING_ACTION_KEY` (N). On the Desk site, `JARVIS_ACTION_KEY` must hold the same value, plus the B2 plan variables `DESK_PLAN_STORAGE=b2`, `B2_PLAN_REGION`, `B2_PLAN_BUCKET`, `B2_PLAN_KEY_ID`, `B2_PLAN_APP_KEY`. The B2 bucket CORS must allow `PUT` from the MCP site origin. Portal sign-in also needs `A2Z_ADMIN_ORIGIN` and `DASHBOARD_KEY` (N).
- [ ] `CONTAINER_PIPELINE_ID` (N): defaults to Dispatch's ID.
- [ ] `GHL_PIPELINE_ID`, `CHANGE_ORDER_PIPELINE_ID`, `LABOR_PIPELINE_ID` (N): optional overrides.

Marketplace custom page (staff sign-in):
- [ ] `GHL_APP_SHARED_SECRET` (N): the app's Shared Secret. Voice also needs it to be non-empty.
- [ ] `GHL_SESSION_SECRET` (N): its own random value, 32+ characters.
- [ ] `GHL_MARKETPLACE_CLIENT_ID`, `GHL_MARKETPLACE_CLIENT_SECRET` (N).
- [ ] `GHL_MARKETPLACE_INSTALL_URL` (N).
- [ ] `GHL_MARKETPLACE_COMPANY_ID` (N).
- [ ] `GHL_MARKETPLACE_ALLOWED_USERS` (N): comma-separated GHL user IDs. **Must include every user in `VOICE_SLACK_LINKS`.**
- [ ] `GHL_MARKETPLACE_MAIL_USERS` (N): users who can also see mail.
- [ ] `GHL_MARKETPLACE_ADMIN_USERS` (N): users who can also see alerts, diagnostics and the Jose team in the city.

- [ ] `A2Z_OWNER_GHL_USER_ID` (N, VM): the owner's HighLevel user ID (in Admin > People, open yourself and pick "Enter an ID by hand" to see it). Only this person, signed in through HighLevel and still an administrator, sees **Backup Groq keys**. Not set: nobody does.
- [ ] Once users are saved in Admin > People, that list decides who can open the app. A person needs **Can open this app**, Administrator, Mailbox access or Desk write. A person who was only imported from HighLevel is refused. `GHL_MARKETPLACE_ALLOWED_USERS` counts only until an admin saves that person.

## 4. Mail district

Set these on both Email Inbox and Operations, then redeploy the Inbox first.
- [ ] `MCP_COMMAND_CENTER_TOKEN` (N, VM): counts only.
- [ ] `MCP_MAIL_TOKEN` (N, VM): read mail.
- [ ] Per-person mail: a person key (admin-made `a2z_...` key, or an `MCP_TOKENS` entry with a `ghlUserId`) reads and drafts only in that person's own mailbox: the email of their HighLevel user (needs `GHL_PIT_TOKEN` with the `users.readonly` scope). The mailbox must be active in Inbox Team access with its password saved. `MCP_KEY` and `DONUT_KEY` keep the default mailbox. People signed in through HighLevel or a linked Slack user follow the same rule on the dashboard, in the agents and on calls (needs `MCP_COMMAND_CENTER_TOKEN` and an Inbox whose `/api/mcp/command-center` honors `X-A2Z-Mailbox`). Deploy the Email Inbox change first: an Inbox that does not echo `X-A2Z-Mailbox` is refused for person keys, so nothing from the default mailbox is shown.
- [ ] `MCP_MAIL_DRAFT_TOKEN` (N, VM): create drafts.
- [ ] `EMAIL_MCP_URL`, `EMAIL_MCP_API_KEY`, `EMAIL_MCP_WRITE_API_KEY` (N): JARVIS email tools.
- [ ] `JARVIS_EMAIL_URL`, `JARVIS_EMAIL_SYNC` (`off` turns it off), `JARVIS_EMAIL_PAGES` (N): optional.
- [ ] `MAIL_SUMMARY_ALLOWLIST`, `MAIL_SUMMARY_BLOCKLIST` (N): optional sender filters.

## 5. Voice / Call Jose (Tailscale serves `/voice.html`)

Required:
- [ ] `VOICE_ENABLED=1` (N).
- [ ] `VOICE_ORIGIN=https://a2z-mcp.tail24a93f.ts.net` (N and VM): private Tailscale origin only, no path.
- [ ] `SLACK_SIGNING_SECRET` (N, plus VM if the VM answers Slack): same value on every server that creates or opens voice links.
- [ ] `VOICE_SLACK_APP_ID` (N): starts with `A`.
- [ ] `VOICE_SLACK_LINKS` (N): `{"TEAMID:MEMBERID":"<GHL user id>"}` on one line.
- [ ] `VOICE_APPROVED_REASONING` (N): `groq`, `gemini` or `openrouter`, plus the matching key below.

Speech to text:
Order: our speech service, then Groq, then the browser, then typing. Set each one you want in the chain. Browser recognition often fails inside HighLevel with a `network` error, so set at least one server choice.

- [ ] Browser (approved): `VOICE_BROWSER_STT_APPROVED=1`. Chrome sends this audio to Google.
- [ ] Our service on the VM ([deploy/stt](../deploy/stt/README.md)): `VOICE_WHISPER_URL`, `VOICE_WHISPER_KEY`, `VOICE_WHISPER_ACCESS_CLIENT_ID`, `VOICE_WHISPER_ACCESS_CLIENT_SECRET` (N). Optional: `VOICE_WHISPER_TIMEOUT_MS` (3500), `VOICE_WHISPER_MODEL`. Set these only after its speed test passes.
- [ ] Or Groq STT: `VOICE_GROQ_STT_APPROVED=1`, `VOICE_GROQ_STT_MODEL`.

Text to speech (optional; Kokoro in the browser is the default):
- [ ] `VOICE_KOKORO_VOICE`, `VOICE_KOKORO_DTYPE`, `VOICE_KOKORO_DEVICE`.
- [ ] `VOICE_TAILNET_URL`, `VOICE_TAILNET_SECRET` (N): the office Mac's Kokoro over Tailscale, for calls inside HighLevel. See [TAILNET-VOICE.md](TAILNET-VOICE.md).
- [ ] `VOICE_TTS_URL`, `VOICE_TTS_KEY`: self-hosted TTS.
- [ ] `VOICE_TTS_BACKUP_URLS`, `VOICE_TTS_BACKUP_KEYS` (VM) and `VOICE_TAILNET_BACKUP_URLS`, `VOICE_TAILNET_BACKUP_SECRETS` (N): backup voice computers. Optional.
- [ ] `VOICE_EXTERNAL_TTS_APPROVED`, `VOICE_EXTERNAL_TTS_URL`, `VOICE_EXTERNAL_TTS_KEY`: external TTS, only with approval.

Models and limits (optional; the code sets defaults and caps):
- [ ] `VOICE_GEMINI_MODEL`, `VOICE_OPENROUTER_MODEL`.
- [ ] `VOICE_DAILY_SESSIONS` (default 50), `VOICE_DAILY_TURNS` (100), `VOICE_SESSION_MINUTES` (10, max 15), `VOICE_SESSION_TURNS` (20).
- [ ] `VOICE_PROVIDER_TIMEOUT_MS` (8000; a live value of 4500 cuts long answers off), `VOICE_MAX_OUTPUT_TOKENS` (256; reasoning models get at least 512), `VOICE_EXTRACT_TIMEOUT_MS`.
- [ ] `VOICE_LOCAL_MEMORY`: local testing only.

## 6. AI providers

- [ ] `GROQ_API_KEY` (N, VM): summaries, JARVIS and voice. `GROQ_MODEL`, `GROQ_MAX_TOKENS` are optional.
- [ ] Groq model: `openai/gpt-oss-120b` everywhere. A blank value or the old `openai/gpt-oss-20b` in `GROQ_MODEL`, `JARVIS_GROQ_MODEL` or `INTEL_GROQ_LARGE_MODEL` also means 120b. Any other value wins.
- [ ] `A2Z_VAULT_KEY` (N, VM): secret, 64 hex characters (`openssl rand -hex 32`). Seals the backup Groq keys the owner adds on the Alerts page. Same value on Netlify and the VM when they share Supabase. If it is lost or changed, saved backup keys cannot be read: remove them and add them again. Backup keys take over when Groq refuses, limits or fails the main `GROQ_API_KEY`, which must stay set. Keys from the same Groq organization share its limits, so use another organization for more capacity.
- [ ] `VOICE_GROQ_MODEL` (N, VM): Jose's first model. Wins over `GROQ_MODEL` and is used as written, so `openai/gpt-oss-20b` works here. Default `openai/gpt-oss-120b`.
- [ ] `VOICE_GROQ_BACKUP_MODEL` (N, VM): optional. Jose's second model, asked when the first is limited or down. Default: the other one of 120b and 20b. `off` uses one model. Groq limits each model separately. The log line `jose_model` shows the model, tokens and status of each call.
- [ ] `JARVIS_GROQ_MODEL`, `JARVIS_GROQ_BACKUP_MODEL` (N): optional. The chat default is `openai/gpt-oss-120b`; a set value wins.
- [ ] `SLACK_REVIEW_CHANNEL` (N or VM): optional. Channel ID for the Monday call review. Unset means no post. Uses `SLACK_BOT_TOKEN`.
- [ ] `REPORT_STALE_MS` (N, VM): optional. On Netlify, unset keeps one source's last good value for 15 minutes when that source times out. `0` turns it off.
- [ ] `GEMINI_API_KEY`, `GEMINI_MODEL` (N): Gemini agent. The model defaults to `gemini-2.5-flash`.
- [ ] `OPENROUTER_API_KEY` (N): only if OpenRouter is used.
- [ ] `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN`, `CLOUDFLARE_AI_MODEL` (N): Workers AI.
- [ ] `MODEL_TIMEOUT_MS` (N): optional.

## 7. Jose runtime (VM, `deploy/JOSE.md`)

- [ ] `JOSE_TOKEN` (J, N): same value on both sides.
- [ ] Relay path: `JOSE_RELAY=supabase` (J), plus `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (J, N).
- [ ] Or the direct path: `JOSE_RUNTIME_URL` (N), plus `JOSE_ACCESS_CLIENT_ID`, `JOSE_ACCESS_CLIENT_SECRET` if Cloudflare Access is in front.
- [ ] `JOSE_MCP_URL`, `JOSE_MCP_READ_TOKEN` (J): read-scoped token.
- [ ] `JOSE_CONFIG`, `JOSE_STATE_DIR`, `JOSE_PORT` (J): optional.
- [ ] `JOSE_GROQ_UNBILLED`, `JOSE_OPENCLAW_GATEWAY_TOKEN` (J): optional.

## 8. Shared memory / storage

- [ ] `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (N, VM). `SUPABASE_KEY` is an older name the code also reads.
- [ ] `REQUIRE_SHARED_MEMORY=1` (VM): already set in compose. The VM refuses to start without Supabase.
- [ ] `USE_CORE_STORAGE`, `CORE_READER_DB_URL` (N): optional read-only core database.
- [ ] `A2Z_STORE_DIR`, `DATA_DIR` (VM): optional paths.
- [ ] `A2Z_USERS` (N, VM): user directory, if used.

## 9. Slack

- [ ] `SLACK_BOT_TOKEN` (N): briefings and posts.
- [ ] `SLACK_BRIEFING_CHANNEL` (N).
- [ ] `A2Z_SLACK_CHANNELS` (N, plus VM if it serves MCP): comma list `C0123ABCD:ops,C0456EFGH:dispatch`. Channel IDs the Donut Slack reads and sends may use. Without it `ops_slack_feed` and `ops_slack_channels` stay hidden. The bot must be a member of each channel (scopes `channels:history`, `groups:history`, `users:read`).
- [ ] `A2Z_SLACK_TOKEN_KEY` (N): 32 random bytes, 64 hex characters. Encrypts each person's Slack token. Changing it disconnects everyone.
- [ ] `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` (N): from the Slack app's Basic Information page. They turn on the `/connect-slack` page. See `docs/slack-as-person.md`.
- [ ] `SLACK_ALLOWED_USERS`, `A2Z_SLACK_ADMIN_USERS` (N).
- [ ] `SLACK_APP_TOKEN` (VM): only if the VM answers `/call-a2z` through Socket Mode.

## 10. Billing and status tiles (optional)

- [ ] `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (N): account balance, and calls from Donut. See [CALLS.md](CALLS.md).
- [ ] `A2Z_CALL_FROM` (N, optional): `+1` and 10 digits. The usual number for calls when the account has more than one.
- [ ] `A2Z_PUBLIC_URL` (VM only): the public https address, for the Slack sign-in and calls. Netlify sets `URL` itself.
- [ ] `NETLIFY_ACCESS_TOKEN`, `ESTIMATING_NETLIFY_SITE_ID`, `DISPATCH_NETLIFY_SITE_ID`, `LEDGER_NETLIFY_SITE_ID` (N).
- [ ] `NETLIFY_CREDITS_REMAINING`, `NETLIFY_CREDITS_AS_OF` (N): date as `YYYY-MM-DD`.
- [ ] `MAKE_ZONE` (e.g. `us2.make.com`), `MAKE_ORG_ID`, `MAKE_API_TOKEN` (N).
- [ ] `MAKE_CYCLE_CREDITS`, `MAKE_CYCLE_START`, `MAKE_CREDITS_REMAINING`, `MAKE_CREDITS_AS_OF` (N).

## 11. Intel, dev runner, search, edge (optional)

- [ ] `INTEL_WORKER_ON=vm` (VM, set in compose), `RUN_SCHEDULES_ON`, `SCHEDULER`.
- [ ] `INTEL_EMBEDDINGS`, `INTEL_WEB`, `INTEL_REPOS`, `INTEL_ROUTES`, `INTEL_SCOPES`, `INTEL_MCP_SERVERS`, `INTEL_MEMORY_TTL_DAYS`, `INTEL_SYNC_BUDGET_MS`, `INTEL_CF_EMBED_MODEL`, `INTEL_GEMINI_EMBED_MODEL`, `INTEL_GROQ_LARGE_MODEL`.
- [ ] `SEARXNG_URL` (set in compose), `SEARXNG_TOKEN`, `SEARXNG_CATEGORIES`, `SEARXNG_LANGUAGE`, `SEARXNG_SECRET` (VM).
- [ ] `DEV_RUNNER`, `DEV_REPOS`, `DEV_WORKDIR`, `DEV_GITHUB_PR_TOKEN`, `DEV_TASK_MINUTES`, `DEV_COMMAND_SECONDS`, `DEV_MAX_ATTEMPTS` (VM). `GITHUB_TOKEN` for repo reads.
- [ ] `JARVIS_EXECUTE`, `JARVIS_HISTORY_CHARS` (N).
- [ ] `EDGE_URL`, `EDGE_KEY` (N, edge worker): same key on both.
- [ ] `MCP_TOKENS`, `MCP_URL_TOKEN` (N, VM): extra scoped MCP tokens.
- [ ] Estimating Desk Ask AI: add one `MCP_TOKENS` entry, `{ "name": "desk-ask-ai", "sha256": "<sha256 of the token>", "scopes": ["desk:read","core:read","memory:read","memory:team"], "ghlUserId": "<HighLevel user id>" }`. Put the token itself in the Desk's Netlify as `A2Z_MCP_TOKEN`, and this server's `/mcp` address as `A2Z_MCP_URL`.
- [ ] `A2Z_ADMIN_ORIGIN` (N).
- [ ] Alert and metric tuning: `ALERT_ALLOW_SAMPLE`, `METRIC_HISTORY`, `SOURCE_BUDGET_MS`, `SOURCE_DOWN_AFTER` (N).

Local or preview only. Do not set in production: `A2Z_SANDBOX_KEY`, `A2Z_PREVIEW_ACCESS_KEY`, `A2Z_JARVIS_LOCAL_DIR`, `VOICE_LOCAL_MEMORY`, `JARVIS_CHROME`, `JARVIS_PLAYWRIGHT_MODULE`.

Netlify sets these itself. Do not add them: `URL`, `CONTEXT`, `COMMIT_REF`, `DEPLOY_ID`.

## Check after setting

1. Open Diagnostics on the dashboard and run a fresh check. The `config` block shows which integrations are set (Dashboard, Desk, Dispatch, Ledger, GHL, Twilio, Make, Netlify, Groq).
2. Voice: open the Slack link in Chrome, Start, and say one read-only question.
3. Jose: ask "what's next on <job>". A `bridge_config` error means `ESTIMATING_URL` or `ESTIMATING_ACTION_KEY` is wrong.
