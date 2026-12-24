# Shared memory and metric history

A2Z uses only `a2z_jarvis_kv` for Supabase memory. LCP uses only `lcp_jarvis_kv`. Set the same A2Z Supabase project URL and service-role key on Netlify and the VM. Intel knowledge, research, tool approvals, and `config:*` records use the same app store. The `shared` Intel scope is a label inside that store.

Netlify uses the `a2z-jarvis` Blobs store when Supabase is unset. The standalone server uses its local volume in that case. With `REQUIRE_SHARED_MEMORY=1`, the VM logs an error for missing Supabase configuration and returns HTTP 503 with `status: "degraded"` and `memory: "local"` from `/health`. A configured store reports `memory: "supabase"`. Netlify reports either `supabase` or `blobs`. During a detected outage the VM reports degraded health when shared memory is required.

The VM keeps a mirror and ordered outbox under `/data/jarvis-outbox` on `a2z-data`. Reads can use an existing mirror during an outage. A write that cannot reach Supabase is persisted locally and the request receives a storage error. This prevents a queued one-time claim from authorizing an action. The VM retries every 30 seconds and before store operations. Replayed writes preserve their conditions. For previously observed keys, queued unconditional writes also compare against the observed version, so a newer remote write wins. Queue and conflict logs include counts.

## Metric snapshots

Apply `supabase/migrations/20261130000000_a2z_metric_snapshots.sql` through the existing Supabase migration process. The SQL creates `a2z_metric_snapshots(id, taken_at, period, metric, value, dims, source)`, an index on `(metric, period, taken_at desc)`, and the batch insert and rollup functions. RLS is enabled. Execution and table access are granted to the service role.

Each live dashboard report and scheduled alert pull writes one batch of numeric KPI values. A repeated value with the same source time and dimensions is skipped. Pipeline KPIs carry the pipeline ID. Request periods or custom date ranges are saved as dimensions. Sample pulls skip recording.

A daily lease in the shared memory store selects one rollup writer. The job averages completed UTC hours and days per metric, source and dimension set. It retains 14 days of raw samples and 180 days of hourly data. Daily data is retained indefinitely. When Supabase is unset, the platform selected by `RUN_SCHEDULES_ON` rolls up its local history.

The read-only MCP and Jarvis tool `metric_history({ metric, from, to, period })` accepts ISO dates or timestamps and `raw`, `hour` or `day`. The response includes up to 500 rows ordered from oldest to newest with a trend containing `first`, `last`, `change`, `min` and `max`. An empty range returns no rows and a null trend. For example, ask Jarvis for the `funnel.leads` trend last week. Use `dims` to identify the report period and pipeline for each data series.

When Supabase is unset, the VM appends to `/data/metrics/<yyyy-mm>.jsonl`. Netlify stores one `metrics/<yyyy-mm-dd>` key per day in the app's Blobs store. The history tool reads the current runtime's fallback.

## Setup and defaults

| Setting | Default and use |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Unset. Set both on Netlify and the VM. The VM also accepts `SUPABASE_KEY` as a legacy alias. |
| `REQUIRE_SHARED_MEMORY` | Off locally. Compose sets `1`. |
| `DATA_DIR` | `/data` on the VM, unset on Netlify. |
| `RUN_SCHEDULES_ON` | `netlify`. Set to `vm` in both environments to run the metric rollup on the VM. |
| `METRIC_HISTORY` | On for live reports. Set to `off` to disable writes and rollups. |
| `MEM_ALERT_PCT` | `85`. The VM reports three consecutive high readings and one recovery. |
| `MEMINFO_PATH`, `MEM_ALERT_STATE_DIR` | `/proc/meminfo` and `.deploy-state`. Overrides are available for tests. |
| `HC_PING_URL` | Unset. Use the existing Healthchecks.io URL. |
| `INTEL_SCOPES`, `INTEL_WORKER_ON` | `a2z,shared` and Netlify background work. Set the worker to `vm` on Netlify and the VM. Compose sets it on the VM. |
| `INTEL_REPOS`, `INTEL_MCP_SERVERS` | Unset. Supply the allowlisted A2Z and Estimating Desk repos. Put SOP files in an allowlisted repo or upload them through Intel. Supply a JSON array with the configured Email and Estimating Desk MCP endpoints and credential variable names. Tool mutations, sends and financial actions require one-time approval for 10 minutes. |
| `INTEL_WEB`, `INTEL_EMBEDDINGS` | Web on and embeddings `auto`. Use `off` for fixture-only use. |
| `INTEL_CF_EMBED_MODEL`, `INTEL_GEMINI_EMBED_MODEL` | `@cf/baai/bge-small-en-v1.5` and `gemini-embedding-001` when configured. |
| `INTEL_GROQ_LARGE_MODEL`, `MODEL_TIMEOUT_MS`, `INTEL_SYNC_BUDGET_MS` | `openai/gpt-oss-120b`, `20000` and `8000`. |
| `INTEL_ROUTES`, `INTEL_MEMORY_TTL_DAYS` | Unset. The router and fact store use their built-in rules. |
| `GITHUB_TOKEN` | Unset for Intel. Configure read access for private indexing and Actions read access in the VM's updater configuration for fallback images. |
| `SEARXNG_URL`, `SEARXNG_SECRET` | Unset outside Compose. Set `SEARXNG_URL=http://searxng:8080` in the VM environment and provide a generated secret for the container. |
| `SEARXNG_LANGUAGE`, `SEARXNG_CATEGORIES`, `SEARXNG_TOKEN` | `en`, unset and unset. Set the last only when search uses an authenticating proxy. |
| `DEV_RUNNER`, `DEV_REPOS`, `DEV_GITHUB_PR_TOKEN` | Off, unset and unset. The token, if enabled, belongs to A2Z alone with Contents and Pull requests write permissions. Validated patches can open a draft on a `jarvis/*` branch. |
| `DEV_WORKDIR`, `DEV_MAX_ATTEMPTS`, `DEV_COMMAND_SECONDS`, `DEV_TASK_MINUTES` | `/data/dev`, `3`, `240` and `15`. |
| `A2Z_ADMIN_ORIGIN`, `A2Z_SLACK_ADMIN_USERS` | Origin falls back to `VOICE_ORIGIN`. Admin users default to none and must also be in `SLACK_ALLOWED_USERS`. Admin tickets need an HTTPS origin and a dashboard key of at least 24 characters. |
| `VOICE_KOKORO_VOICE`, `VOICE_KOKORO_DTYPE`, `VOICE_KOKORO_DEVICE` | Voice unset, automatic dtype, device `auto`. See `VOICE_ENV.example`. |
| `A2Z_VM_CREDENTIALS_VERIFIED` | Unset GitHub repository variable. Set `1` after checking GCP workload identity, the deploy service account, and the pinned VM host key. |
| `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`, `GCP_PROJECT`, `A2Z_VM_SSH_HOST_KEY` | Unset GitHub repository variables used by push deployment. |
| `A2Z_LEGACY_VM_BUILD` | Off. Retained for a staged transition from the previous updater. The default fallback loads CI-built images. |
| `VM_BUILD_FALLBACK` | Off. In `.autoupdate.env` only. `1` lets the updater build a commit on the VM once when its release download is stuck. |

Netlify Deploy Previews have a fixture-only functions directory and keep the dashboard key form. Enter `a2z-local-sandbox-key` by default. For a private preview key, set `A2Z_PREVIEW_ACCESS_KEY` only in the Netlify Deploy Previews Functions scope, with at least 16 characters. Preview changes use temporary memory and can reset between function instances.

Use `npm run sandbox` to exercise the dashboard with sample data and fixture model responses. The local URL is [http://127.0.0.1:4174](http://127.0.0.1:4174/#key=a2z-local-sandbox-key). The sandbox uses `A2Z_SANDBOX_KEY` or the shown fixture key. Run `node scripts/smoke-sandbox.mjs` to check it without a browser.

Create the external Docker network `jarvis-search` with IPv6 enabled, or let bootstrap create it. Run one `searxng` service from the A2Z Compose project. Remove the `searxng` service from LCP's compose file and join the shared network. Both stacks can then use `http://searxng:8080`. Keep the container at 160 MB RAM and 320 MB memory plus swap. Consider 256 MB RAM only if `docker stats` shows sustained use above 140 MB after 24 hours, and document the change in Compose.

In Slack, import the updated app manifest, install or reauthorize the app with the `commands` scope, and verify the existing `VOICE_SLACK_APP_ID`, `VOICE_SLACK_LINKS`, signing secret and voice origin. For HTTP delivery, point `/call-a2z` at `/api/slack/voice`. Use the existing app-level token for Socket Mode. Verify the Netlify and VM worker stores agree before issuing admin links across deployments.

## Port to LCP

- [ ] Copy the memory store validation and outbox from `netlify/functions/lib/jarvis-store.mjs`, `netlify/functions/lib/memory-outbox.mjs`, and the health wiring from `server/index.mjs` and `netlify/functions/health.mjs`.
- [ ] Copy the metric migration, `netlify/functions/lib/metric-history.mjs`, `netlify/functions/metric-rollup-scheduled.mjs`, and the lease from `netlify/functions/lib/schedules.mjs`.
- [ ] Rename table, sequence, indexes and RPCs from `a2z_` to `lcp_`. Use `lcp-data` and port 8081. Use an LCP-specific advisory lock number. Keep LCP credentials and its Blobs namespace.
- [ ] Record from LCP's `dash-sync` pull and LCP's alert schedule. Map its KPI families and source timestamps. Register `metric_history` in its agent and MCP registries.
- [ ] Copy and adapt `test/metric-memory.test.mjs` and the health and MCP assertions in `test/server.test.mjs`. Check the expected fallback paths and cross-app key rejection.

## Universal user ID

Each person has one universal user ID (`uid`): `u_` plus 10 lowercase base32 characters. It never changes and is never reused. Set `active: false` when someone leaves. Email is out of scope: the directory has no email field, and the email app, email MCP and mail tokens work as before.

**Where users live**
- `config:users` in `a2z_jarvis_kv`. Edit it in **Admin → People**. Add user creates a UID, maps Slack and HighLevel IDs, and assigns permissions through a form. Configuration saves are versioned (last 20) and invalidate local caches immediately. Other running instances refresh the directory within 5 seconds. No deployment is required for user changes.
- `A2Z_USERS` env var as a fallback (JSON array, same fields). Used before a stored directory exists. Access checks fail closed if the authoritative store is unavailable.

**Entry**

```json
{ "u_abcdefghij": { "name": "Jesse", "ghlUserId": "HighLevel user ID", "slackUserId": "U0BKZQQ68HZ",
  "deskAdmin": true, "roles": ["admin", "mailbox"], "active": true } }
```

**Admin menu**
- The Alerts tab is now **Admin**: People, Alerts, Keys, Jose, Research. With `A2Z_OWNER_GHL_USER_ID` set, only that person can open it (HighLevel sign-in, their own Slack admin link, or `DONUT_KEY`). The server refuses everyone else on `/api/behavior`, `/api/people`, `/api/keys`, `/api/users/import`, `/api/slack-link`, `/api/mail-filters` and alert changes. Not set: every admin keeps it, and the menu says so.
- People are linked by name. Slack names need the bot scope `users:read`; HighLevel names need `users.readonly`. IDs can still be typed.
- Role `slack-off` turns Slack Jose and `/call-a2z` off for one person and keeps their Slack ID.
- Slack senders saved in the editor need "Company numbers" (`dashboard`, or a permission that includes it) to ask about the operating report.

**Personal Jose settings** (`people/<uid>/prefs`)
- About, answer style and private notes. Used only in that person's own replies, in chat and on calls. They change wording, never access.
- Slack DM: `my settings`, `about me: ...`, `my style: ...`, `remember: ...`, `forget 1`, `clear my settings`.
- To Jose, `remember:` saves a private note. `remember for all agents:`, and teaching a named agent from Slack, need an admin. Thumbs up or down still trains the shared playbook.

**Rules**
- Resolution order: HighLevel sign-in, then the Slack sender, then `ESTIMATING_DASHBOARD_USER_ID` for the dashboard key.
- Chat history and the Jose pending preview are keyed by `uid`, so Slack, the dashboard and HighLevel share one history.
- Desk writes need `deskAdmin: true` and the "confirm" step.
- Slack: directory users with a `slackUserId` can talk to Jose. Admin links need the `admin` role. Legacy environment allowlists remain available before the first directory save. After the first save, Slack and HighLevel access follows active directory mappings. The editor imports existing environment allowlists when no `A2Z_USERS` directory exists.
- The Offboard user action disables login and Slack/voice access, revokes the person’s MCP credential, and preserves the UID and history. Reactivation requires a fresh session and a newly issued MCP token.
- Issue or rotate a scoped MCP credential from the user editor. The token is displayed once and only its SHA-256 hash is stored. Keep the full-access MCP service key for service integrations.
- Logs show the `uid` only. See [production readiness and user administration](docs/MCP-PRODUCTION.md).

**Moving old history**
- `node server/migrate-user-ids.mjs` reports only. `--apply` copies chats from the HighLevel ID, `dashboard:<HighLevel ID>` and `slack:<Slack ID>` namespaces to the `uid`, then verifies. Old keys stay.
- `--cleanup` deletes old keys only 30 days after a verified copy.
- On the VM: `sudo docker compose exec a2z-mcp node server/migrate-user-ids.mjs`.

**Port to LCP:** copy `lib/users.mjs`, `lib/users-migrate.mjs`, `server/migrate-user-ids.mjs` and `test/users.test.mjs`. Rename `A2Z_USERS` to `LCP_USERS` and use `lcp_jarvis_kv`.
