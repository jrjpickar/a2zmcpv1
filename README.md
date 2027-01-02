# A2Z Operations deployment

Deploy this directory as a new Netlify project. The sibling Estimating Desk patch contains one new file. Copy it to `netlify/functions/metrics-export.js` in the existing Estimating Desk repository and redeploy that project. Dispatch and Ledger already contain protected exports in the supplied releases. If an existing production deploy predates its export, deploy the corresponding supplied release before connecting it.

## Configuration

Set runtime variables in each site's Netlify settings. Generate distinct, random keys of at least 16 characters. Keep them out of Git.

| Site | Variables | Purpose |
| --- | --- | --- |
| A2Z Operations | `DASHBOARD_KEY`, `MCP_KEY` | Dashboard access and separate MCP client access |
| A2Z Operations | `ESTIMATING_ACTION_KEY` | Shared secret matching the Desk’s `JARVIS_ACTION_KEY` |
| A2Z Operations | `ESTIMATING_URL`, `DISPATCH_URL`, `LEDGER_URL` | HTTPS production origins of the three applications |
| A2Z Operations | `ESTIMATING_EXPORT_KEY`, `DISPATCH_EXPORT_KEY`, `LEDGER_EXPORT_KEY` | Match the respective site's `METRICS_EXPORT_KEY` |
| Each source site | `METRICS_EXPORT_KEY` | Enables its protected export |
| Estimating Desk | Existing `GHL_PIT_TOKEN`, `GHL_LOCATION_ID`, `GHL_PIPELINE_ID`, `GHL_MULTI_GC_PIPELINE_ID` | Uses the Desk's location and pipeline setup. Set `GHL_MULTI_GC_PIPELINE_ID=off` only if that pipeline does not exist |
| A2Z Operations | `GHL_PIT_TOKEN`, optional `GHL_LOCATION_ID`, `CONTAINER_PIPELINE_ID` | Direct container sales pull. Requires an A2Z location token with `opportunities.readonly`. The default IDs come from Dispatch |
| A2Z Operations | Optional `USE_CORE_STORAGE`, `CORE_READER_DB_URL` | Read-only access to the shared A2Z core database. See [Core storage](#core-storage-read-only) |
| A2Z Operations | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Live account balance. Use the account that owns the billed balance |
| A2Z Operations | `NETLIFY_ACCESS_TOKEN`, `ESTIMATING_NETLIFY_SITE_ID`, `DISPATCH_NETLIFY_SITE_ID`, `LEDGER_NETLIFY_SITE_ID` | Published deploy state and latest production build state. Use a dedicated Netlify token with access to these sites |
| A2Z Operations | `NETLIFY_CREDITS_REMAINING`, `NETLIFY_CREDITS_AS_OF` | Dated credit balance from the Netlify team billing page |
| A2Z Operations | `MAKE_ZONE`, `MAKE_ORG_ID`, `MAKE_API_TOKEN` | Live organization usage with `organizations:read`. Set the zone hostname, for example `us2.make.com` |
| A2Z Operations | `MAKE_CYCLE_CREDITS`, `MAKE_CYCLE_START` | Optional cycle allowance and start date in the Make organization's time zone. The estimate uses live usage where the start is covered by the 30-day API window. Update allowance and start on renewal |
| A2Z Operations | `MAKE_CREDITS_REMAINING`, `MAKE_CREDITS_AS_OF` | Optional dated billing snapshot. Used when the dashboard cannot derive a cycle estimate |
| Accounting Ledger | `BANK_CONNECTIONS_JSON` and, for Plaid, `PLAID_CLIENT_ID`, `PLAID_SECRET`, optional `PLAID_ENV` | Read-only bank balance connections. See the configuration below |
| A2Z Operations | Optional `MONTHLY_CASH_BURN_USD` | The fallback burn uses the preceding 90 full days of recorded Ledger bill payments divided by three. It can omit payroll, debt or other outflows recorded elsewhere and excludes collections |

### Mail district

Set these variables in **Production → Functions** and redeploy the Email Inbox first, then Operations. Generate a different random value for each mailbox token with `openssl rand -hex 32`, then copy the corresponding value to both sites.

| Variable | Where to set it | Purpose |
| --- | --- | --- |
| `MCP_COMMAND_CENTER_TOKEN` | Both sites | Counts only. Keep the current working value. |
| `MCP_MAIL_TOKEN` | Both sites | Mail list and body reads, Command Center queues, summaries, and JARVIS mailbox snapshots. |
| `MCP_MAIL_DRAFT_TOKEN` | Both sites | Creates drafts in the Inbox app's Drafts view. |
| `MCP_IONOS_EMAIL`, `IONOS_ALLOWED_MAILBOXES`, `A2Z_MODE=live` | Email Inbox | Select and allow the integration mailbox. Provide its password through the existing HighLevel credential mapping or `MCP_IONOS_PASSWORD`. |
| `GROQ_API_KEY`, optional `GROQ_MODEL` | Operations | Enables the dashboard's AI summary of the INBOX folder. |
| `MCP_KEY` | Operations | Existing bearer key for `/mcp`. For the standalone server, use `MCP_AUTH_TOKEN` in its `.env`, along with the mailbox tokens. |

The dashboard Mail district keeps polling counts and can load Command Center queues on demand. Summaries send subjects, sender names and up to 2,000 UTF-8 bytes of plain text per message to Groq. A summary leads with what needs a person. Newsletters, automated notices and repeats of one thread are left out and counted; a notice about a bid, a deadline or money stays in. Attachments are excluded. The mailbox scope is the single account set in `MCP_IONOS_EMAIL`, and dashboard mail access follows the existing dashboard or HighLevel authorization.

Reconnect the MCP client after deployment to refresh its tools. The read token enables `a2z_mail_folders`, `a2z_mail_list`, `a2z_mail_read` and `a2z_mail_command_center`. The draft token enables `a2z_mail_create_draft`. MCP clients authenticate with the Operations MCP key. Anyone holding that key has access to the mailbox tools you enable, so rotate it if it was shared for reports only. Save drafts with a new UUID and reuse it for retries. Open **Drafts** in the Email Inbox while signed in as the integration mailbox to review, edit, and send manually.

Run `npm run build:city` followed by `node scripts/build-sandbox.mjs` to preview the district and sample summaries locally.

### HighLevel Marketplace

Use a **Private** Marketplace app targeting a **Sub-account**. This deployment serves one A2Z company and location and uses the existing Operations data integrations. The Custom Page uses [HighLevel's embedded user context](https://marketplace.gohighlevel.com/docs/other/user-context-marketplace-apps/index.html) to sign staff in individually.

1. Add a **Custom Page** named **A2Z Operations** with URL `https://<operations-domain>/?highlevel=1`. Open it from the actual HighLevel sub-account menu for sign-in. The supported frame origins are `https://app.gohighlevel.com` and `https://app.leadconnectorhq.com`. For a white-label console, add its exact HTTPS origin in both `netlify.toml` and `public/app.js`.
2. Add `https://<operations-domain>/api/highlevel/install` as the exact **OAuth redirect URI**. Generate a client key pair and the app's **Shared Secret** in Advanced Settings. Keep the scope selection minimal. If the installer requires a scope, `locations.readonly` is sufficient for this private deployment's installation configuration. Operations uses its existing credentials for CRM data.
3. Set these variables in **Operations Netlify → Functions**, then redeploy:

| Variable | Value |
| --- | --- |
| `GHL_APP_SHARED_SECRET` | Marketplace app Shared Secret |
| `GHL_SESSION_SECRET` | Separate random secret, generated with `openssl rand -hex 32` |
| `GHL_MARKETPLACE_CLIENT_ID`, `GHL_MARKETPLACE_CLIENT_SECRET` | Marketplace app client key pair |
| `GHL_MARKETPLACE_INSTALL_URL` | The standard OAuth authorize URL from Advanced Settings, including the registered redirect URI |
| `GHL_MARKETPLACE_COMPANY_ID`, `GHL_LOCATION_ID` | The intended agency and existing Operations location |
| `GHL_MARKETPLACE_ALLOWED_USERS` | Comma-separated HighLevel user IDs approved to view Operations data |
| `GHL_MARKETPLACE_MAIL_USERS` | Approved user IDs who may also access the configured mailbox and AI summaries |
| `GHL_MARKETPLACE_ADMIN_USERS` | Approved user IDs who may also access alert settings and diagnostics |

4. As the HighLevel installer, open `https://<operations-domain>/api/highlevel/install` in a top-level tab and select the configured sub-account. Operations adds OAuth state and verifies the location during the callback. Netlify Blobs makes each install attempt single use. The exchanged OAuth credentials are discarded after verification because Operations already has separate source credentials.
5. Open the Custom Page as a listed user. Check that an Operations-only user can see the city and that a user explicitly listed for Mail can also see the Mail district. Use a test mailbox while checking the Groq summary. The Diagnostics page's live connection check verifies Groq model access. **Summarize mailbox** exercises actual inference once the email app exposes the message feed.

The session lasts 15 minutes and renews from the HighLevel parent. It is held in an HttpOnly, `SameSite=None; Secure; Partitioned` cookie. A browser that refuses the cookie keeps the short token in memory instead. Full setup steps: `docs/HIGHLEVEL-IFRAME.md`. A user's permissions are checked on every protected request. This is the private staff installation. Only explicitly listed Mail users can read the shared mailbox summaries. External IONOS users and per-user mailbox routing need their own connection and permissions.

Enter credit snapshot dates as `YYYY-MM-DD`. Update them when reconciling. Demo mode is enabled only by `DATA_MODE=sample` and serves synthetic figures. Leave this variable unset in production.

## Live cash balance

Deploy the Ledger files to the existing Ledger project and the MCP files to the existing A2Z Operations project. Configure `BANK_CONNECTIONS_JSON` in the Ledger's server-side Netlify variables. Include one entry per connection. Examples:

```json
[
  {"provider":"plaid","accessToken":"PLAID_ITEM_ACCESS_TOKEN","accountIds":["USD_OPERATING_ACCOUNT_ID"]},
  {"provider":"https","url":"https://bank-gateway.example/balance","token":"READ_ONLY_TOKEN"}
]
```

- **Plaid** requires `PLAID_CLIENT_ID`, `PLAID_SECRET` and a previously linked Item with access to `/accounts/balance/get`. Obtain the access token through Plaid Link in your Plaid integration. Set `PLAID_ENV=sandbox` only for testing. Production is the default. Include the account IDs of the USD deposit accounts used for runway. The balance check uses available balances and records when Ledger received them.
- **HTTPS** sends a read-only GET with bearer authentication to a bank or treasury gateway that returns a numeric `balance`, `currency: "USD"`, and an ISO 8601 `asOf` timestamp with timezone. Return funds available from the intended operating accounts.
- Include each underlying operating account once across all connections. Ledger only exports the combined balance, currency, status and oldest observation time. If any configured connection fails, the total is unavailable and the expense and invoice data still load.
- The MCP receives the total through the existing `LEDGER_URL` and `LEDGER_EXPORT_KEY` and refreshes on its existing 90-second cache. Remove the old manual cash variables. If you previously set `CASH_BALANCE_URL` or `CASH_BALANCE_TOKEN` on MCP, you can remove them when the Ledger feed is active. Check System Health for the cash balance feed and Financial Runway for the total and timestamp.


## Proposal and award history

Set a separate `METRICS_EVENT_KEY` on Estimating Desk. In the A2Z GoHighLevel location, add custom webhook actions for these events:

- Proposal Sent stage entry in the primary and Multiple GCs Bidding pipelines. Send `type` as `proposal`.
- Job Awarded stage entry or Won status in the primary pipeline. Send `type` as `award`.

Each action sends a POST to the Estimating Desk origin at `/.netlify/functions/metrics-export`. Send `Content-Type: application/json` and `x-metrics-event-key` with the event key. Map `opportunityId` to the triggered opportunity ID. Map `occurredAt` to the transition's ISO 8601 timestamp with timezone. If the workflow cannot supply a stable timestamp, use Make to map the source event timestamp. Reuse the same timestamp when retrying delivery.

Example body with placeholder values:

```json
{"type":"proposal","opportunityId":"GHL_OPPORTUNITY_ID","occurredAt":"2026-11-16T17:30:00Z"}
```

The handler keeps events after an opportunity advances and deduplicates retries. Counts use one first observed event per opportunity. Before event coverage starts, current GHL stage and status timestamps provide a partial backfill. Historical proposals and awards that have already advanced can be loaded through the same endpoint if verified timestamps are available.

## HQ and Groq

Click A2Z HQ in the city. It shows rule-based signals (Act, Watch, Good) at once, then a 3 bullet Groq overview. The prompt below it answers questions from the same numbers. `POST /api/ask` uses `GROQ_API_KEY` and `openai/gpt-oss-120b` (override with `GROQ_MODEL`, cap with `GROQ_MAX_TOKENS`, default 900 including reasoning). Groq only runs when someone opens HQ or asks. The same question on the same data reuses the answer for 10 minutes. Only aggregates are sent: no crew names or contact data.

## Diagnostics

The Diagnostics tab (`GET /api/diagnostics`, dashboard key) lists every data source, deploy and service with status, the exact error, response time, last check and record counts, plus which variables are set (never their values). It reads the shared 90 second cache. Run fresh check re-reads everything once and verifies the Groq key with Groq's free models endpoint. The alert scheduler records each run so a stalled schedule shows as failing.

## To-do lists

- **Not scheduled yet** (Jobs won): jobs won in the last 90 days with no date, no crew or no record on Dispatch. Matched by GoHighLevel opportunity ID. Containers and change orders are left out.
- **Waiting on an answer** (Proposals sent): open bids in Proposal Sent for 7 days or more, oldest first. Names come from GoHighLevel and are blank with core storage on.
- **Add a dollar value** (Pipeline sales): won jobs in the selected dates with no value.

## Pipeline sales

Multiple GCs Bidding, Hiring and New Customer are excluded from sales by name and by `GHL_MULTI_GC_PIPELINE_ID` when set. Add more pipeline IDs or exact names with `SALES_EXCLUDE_PIPELINE_IDS` (comma separated). Proposal counts still include Multiple GCs bids.

## System health PC

Top fans are the Netlify deploys, RAM sticks are the data feeds. Healthy parts cycle RGB. Setup parts turn amber and slow down. Failed parts stall and flash red. The front power light shows the worst status.

## Live updates and Netlify cost

The page makes one request per refresh: `/api/metrics` now includes triggered alerts, and `/api/alerts` is only called on the Alerts page. It refreshes every 2 minutes while someone is using the page, every 10 minutes after 10 idle minutes, and never while the tab is hidden. One open, active tab is about 30 function calls an hour. Upstream reads are cached for 90 seconds per function instance. Between refreshes the city animates in the browser at no cost.

On each refresh the city compares with the last one: a blue car drives New leads to Proposals sent per new proposal, a gold car drives Proposals sent to Jobs won per new win, and a worker who changed between booked and available walks across. Workers are matched by a hashed Dispatch ID, never the raw ID or phone.

## Alerts

Open **Alerts** in the header. Every metric on the dashboard can have one rule: above or below a threshold for numbers, or not healthy for feeds and deploys. Sales rules also take a period. Rules, the webhook URL (default is the A2Z Make webhook) and the cooldown are saved in Netlify Blobs. Saving or sending needs the dashboard key.

`alerts-scheduled` runs every 15 minutes and exits early when alerts are off or no rule is enabled. Each triggered rule posts once, then waits out the cooldown. A rule that recovers can post again on its next breach. Sample mode only posts with `ALERT_ALLOW_SAMPLE=1`. The Make payload: `event` (`alert.triggered` or `alert.test`), `sentAt`, `count`, `summary`, and `alerts[]` with `id`, `metric`, `group`, `condition`, `threshold`, `value`, `valueText`, `period`, `range`, `severity`, `message`.

## Workforce

Booked and available follow the Dispatch board's own rules (`getLiveBookedIdentifiers`): a worker is booked when on an open job (not closed, not Completed or Cancelled) whose days include today. A job dated earlier that is still open holds its crew today, an open job with no date counts, a night shift ending before it started runs to the next morning, and workers sent home today drop off. Workers are matched by phone or name, like the board. Available is the board's labor roster (the cached Make roster plus manual workers, minus hidden workers) not booked today. The board also drops jobs that GoHighLevel closed; the export cannot see that, so open rows untouched for 21 days are skipped. Diagnostics, Dispatch export shows how each job was counted.

## Credits

Make credits come live from the Make organization (allowance minus consumed) when Make reports them, else allowance minus usage since the last reset. Netlify has no credit API: enter the balance from Usage and billing in Alerts, Billing inputs. `MAKE_CYCLE_*` and `NETLIFY_CREDITS_*` env vars still work as fallbacks.

## JARVIS agents

The JARVIS tab (admins only) runs LangGraph agents on Groq `openai/gpt-oss-20b`. **Main** hands each request to **Email**, **Systems and KPIs**, **Development** (checked automatically by **QC**) or a custom bot you create in the Learning panel. Each agent keeps saved chats (50 per agent, 80 messages each, up to 10 pinned), search, Markdown export, "remember:" lessons, Helpful or Needs work ratings, and a playbook it rewrites every 5 ratings. A new playbook is scored over its next 6 ratings. If its helpful rate falls 20 or more points below the previous version (which needs at least 3 ratings), the previous version is restored and logged. "remember for all agents:" adds to company memory (20 entries of up to 300 characters), which every agent receives. Calls without a chat (no `threadId` or `newThread`) use no storage. Groq is called only when you send a message or a reflection runs. History sent to the model is the last 6 messages within `JARVIS_HISTORY_CHARS` (default 6000).

| Variable | Purpose |
| --- | --- |
| `GROQ_API_KEY` | Required for agents. Optional `JARVIS_GROQ_MODEL` overrides `openai/gpt-oss-20b` |
| `MCP_COMMAND_CENTER_TOKEN`, `MCP_MAIL_TOKEN` | Counters and message bodies. `jarvis-mail-sync` refreshes a snapshot every 30 minutes with no Groq calls |
| `JARVIS_EMAIL_URL`, `JARVIS_EMAIL_PAGES`, `JARVIS_EMAIL_SYNC` | Optional HTTPS override of the command-center URL, INBOX pages of 5 messages per sync (1 to 4, default 2), and `off` to stop the sync |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Optional. Moves JARVIS storage from the Netlify Blobs store `a2z-jarvis` to the Supabase table in `supabase/migrations`. Run that SQL in the Supabase SQL editor first. Keep the service key in Netlify Functions only |
| `JARVIS_EXECUTE` | `off` disables the execution sandbox |

**Execution sandbox.** Paste `/execute {plan JSON}` in any chat, or run a plan Development proposed after QC approves it. Validation runs first and returns a plan hash. **Run in sandbox** needs that exact hash and an audit record, then runs the plan on a throwaway in-memory SQLite copy of A2Z aggregates (no crew names or contacts) in an isolated child process with a 3 second hard timeout and bounded memory and output. Only `SELECT` and `CREATE VIEW` run. Module bindings, refresh schedules and refresh triggers are recorded as staged changes and are never applied to the live dashboard.

**Local check.** `npm run sandbox` serves sample data at `http://127.0.0.1:4174`. The key is `a2z-local-sandbox-key`, and chats are saved in `.a2z-jarvis-local`. Use `node --import ./sandbox/fake-groq.mjs sandbox/server.mjs` for fixture replies with no Groq calls. `npm run validate` loads every function, runs the sandbox once and builds the static preview.

## Core storage (read only)

The shared A2Z core database (Supabase, `core` and `core_api` schemas, defined in the `a2z-storage` repository) can replace the GoHighLevel won-opportunity pull and adds read tools for MCP clients and JARVIS. It is off by default. With the flag off, nothing changes and the `postgres` module is not loaded.

| Variable | Purpose |
| --- | --- |
| `USE_CORE_STORAGE` | `true` turns core reads on. Any other value, or unset, keeps the current behavior |
| `CORE_READER_DB_URL` | Postgres URL for the read-only role `jarvis_reader` through the Supabase transaction pooler (port 6543), for example `postgres://jarvis_reader.<project-ref>:<password>@<pooler-host>:6543/postgres`. Server side only (Netlify Functions and the VM `.env`). Never use a service-role or owner URL here |

With the flag on:

- The operating report reads won sales (labor, containers, sales by pipeline) from `core.jobs` and `core.pipelines` instead of GoHighLevel `/opportunities/pipelines` and `/opportunities/search`. Only won jobs in the requested Pacific date range come back as rows; out-of-range won jobs come back as one aggregate row per pipeline. The report shape is unchanged. If core fails, the GoHighLevel source shows an error; there is no silent fallback.
- MCP lists `core_jobs_search`, `core_job_detail`, `core_revenue_summary`, `core_contacts_search`, `core_recent_messages`, `core_calls_summary`, `core_bids_list` and `core_sync_health` under the scope `core:read` (the main MCP key has every scope; add `core:read` to an `MCP_TOKENS` entry to grant it to a scoped token). JARVIS research tools see the same read tools.
- Every query runs inside a `READ ONLY` transaction with an 8 second statement timeout, as the read-only role. JARVIS never writes to core. JARVIS memory (`a2z_jarvis_kv`, `a2z_metric_snapshots`, Netlify Blobs) is separate and unchanged.
- The Estimating, Dispatch and Ledger metrics exports, Twilio balance, Netlify deploy state and Make usage still come from their own APIs. The Cloudflare edge worker (`edge/`) keeps its direct GoHighLevel reads, because Workers cannot use this Postgres driver.

## Docker server (Google Cloud e2-micro)

The same functions also run as one standalone Node server (`server/index.mjs`) in Docker on a 24/7 Google Cloud Always Free e2-micro VM (Ubuntu 24.04, x86_64, 1 GB RAM). Netlify deploys are unchanged. Docker publishes port 8080 on the VM loopback interface. Point a separately managed Cloudflare named tunnel with a stable HTTPS hostname at `http://127.0.0.1:8080`. Quick Tunnels remain suitable for temporary development. Open the assigned HTTPS address and sign in with `DASHBOARD_KEY`. The session cookie is scoped to that tunnel hostname. `GET /health` is public, and `/mcp` uses `Authorization: Bearer <MCP_AUTH_TOKEN>`. The container has a 512 MB memory limit (768 MB with swap), a 320 MB Node heap and Docker log rotation of 10 MB x 3. JARVIS memory goes to Supabase when `SUPABASE_URL` and `SUPABASE_KEY` are set (run `supabase/migrations` in the Supabase SQL editor first), otherwise to the `a2z-data` volume.

**Dashboard integrations.** The VM dashboard sends mailbox updates over a same-origin WebSocket after sign-in. Set `SLACK_APP_TOKEN` to the Slack app-level token with `connections:write` and enable Socket Mode for Slack events. The existing `SLACK_BOT_TOKEN` and allowed users are still required. Edit mailbox summary filters under **Alerts → Mailbox summary filters**, or set `MAIL_SUMMARY_ALLOWLIST` and `MAIL_SUMMARY_BLOCKLIST` as comma-separated defaults. Entries can be complete addresses or `@domains`.

**Auto update from Netlify.** Run `sudo deploy/setup-auto-update.sh` once on the VM. Every 2 minutes a timer reads `/version.json` from the live Netlify site (written at build time from `COMMIT_REF`) and, when the commit changed, downloads that exact commit from GitHub, builds it while the old container keeps serving, swaps, and waits for `/health` and `/ready`. If the new container is not healthy in 90 seconds the old files and image come back and that commit is skipped until Netlify publishes a newer one. A rollback published in Netlify is followed the same way. Download or network errors are retried on the next run. A broken release download continues where it stopped, in the same run or a later one, and is checked against GitHub's size and SHA-256 before use. If five runs in a row gain under 1 MB, the updater sends one failure ping; with `VM_BUILD_FALLBACK=1` it also builds that commit on the VM once (off by default; it uses the VM's memory and CPU and does not refresh the dev sandbox). Settings live in `.autoupdate.env` (root only, mode 600, never given to the container): `NETLIFY_SITE_URL`, `GITHUB_REPO` (owner/name), `GITHUB_TOKEN` (fine-grained, this repo only, Contents: Read-only) and optional `HC_DEPLOY_PING_URL`. Logs: `journalctl -u a2z-auto-update -n 50`. A check missed while the VM was off runs at the next boot. To update right away: `sudo systemctl start a2z-auto-update`.

**Network.** The VM has no public IPv4, only internal IPv4 and public IPv6. `deploy/setup-ipv6-net.sh` sets systemd-resolved to the public nat64.net DNS64 servers first and Cloudflare IPv6 DNS (`2606:4700:4700::1111`, `2606:4700:4700::1001`) as the backup, in `/etc/systemd/resolved.conf.d/zz-a2z-nat64.conf`, which loads after Google's `gce-resolved.conf` and starts with an empty `DNS=` to clear the metadata server entry. A networkd drop-in sets `DNSDefaultRoute=false` on `ens4` and keeps only `~internal` there. The script is safe to rerun on a VM fixed by hand: it rewrites files only when they differ, removes the old `10-a2z-nat64.conf` names, and restarts nothing when nothing changed. IPv4 only hosts such as GitHub work through nat64.net's NAT64 gateways. If nat64.net is down, hosts that publish IPv6 addresses (Cloudflare, Ubuntu mirrors, Google) still resolve through Cloudflare, but IPv4 only hosts such as GitHub fail until it is back. supabase.com has no IPv6 address. Whether your Supabase project host has one shows in the in-container check in `verify.sh`. Every 5 minutes the health timer restarts resolved if the Global current DNS server is not a nat64.net address. Google internal names (`*.internal`) stay on the metadata server so the guest agent and OS Login keep working. Docker runs with IPv6 and the same DNS servers. All SSH uses `gcloud compute ssh ubuntu@a2z-mcp --zone us-west1-b --tunnel-through-iap --ssh-key-file ~/.ssh/a2z-gcp`. To copy one file, use `gcloud compute scp <file> ubuntu@a2z-mcp:~/a2z-mcp/ --zone us-west1-b --tunnel-through-iap --ssh-key-file ~/.ssh/a2z-gcp`.

**Uptime.** Create a check at Healthchecks.io: Name `A2Z MCP VM`, Schedule **Simple**, Period **5 minutes**, Grace Time **10 minutes**, Integrations **Email** on. Copy its ping URL (`https://hc-ping.com/<UUID>`) into `.env` as `HC_PING_URL`. The `a2z-healthcheck.timer` checks local `/health` and `/ready` every 5 minutes. HTTP 200 pings the URL. Anything else pings `<URL>/fail`, which alerts right away. If the whole VM is down, pings stop and Healthchecks.io emails you after the grace time.

1. From your computer: `deploy/push.sh` copies the repo to the VM over IAP as `ubuntu@a2z-mcp` with `--ssh-key-file ~/.ssh/a2z-gcp`. Then connect with the SSH command above and `cd a2z-mcp`.
2. On the VM: `cd a2z-mcp && deploy/setup-ipv6-net.sh`. It must print a GitHub HTTP status and a `git ls-remote` line.
3. `deploy/bootstrap-vm.sh`. It adds 2 GB swap (swappiness 10), updates the system, turns on unattended upgrades, installs Docker and git, sets SSH to key only, enables ufw with OpenSSH only, asks for `GROQ_API_KEY`, `SUPABASE_URL`, `SUPABASE_KEY` and `HC_PING_URL` without echoing them, starts the stack and installs the health timer.
4. Run `deploy/verify.sh`, then `sudo reboot`, reconnect and run it again. It checks the container, timers, swap, memory, SSH, ufw, DNS64, `curl -6 https://github.com`, `git ls-remote`, a DNS failover test with nat64.net blocked for a few seconds, and that GitHub, the Groq API and Supabase answer from inside the container.
5. Redeploy with `./deploy.sh`. Nothing pulls images or code on a schedule.

For user onboarding, scoped MCP credentials, performance targets, backup and stable ingress verification, see [MCP production readiness](docs/MCP-PRODUCTION.md).

## Checks after deployment

1. Open the dashboard and enter its access key. A GHL Custom Page can use the dashboard origin and prompt for the key.
2. Confirm System Health shows Estimating, Dispatch and Ledger data sources and deploys. Check Twilio and Make against billing.
3. Compare a known labor job, container sale, and assigned worker with their sources. All sales values come from GHL opportunities marked Won, once per opportunity, dated by status change. Labor sales is the Labor pipeline (by name, or set `LABOR_PIPELINE_ID`). Pipeline sales is every other sales pipeline. Dispatch is used for crew only. Labor is one building inside Pipeline sales and counts in its total.
4. Test one proposal and one award transition. Verify the counts persist after the records advance.
5. Connect MCP using `https://YOUR-A2Z-DASHBOARD/mcp` with `Authorization: Bearer <MCP_KEY>`. Discover the read-only `a2z_operating_report` tool.
6. Validate locally with `npm test`. The dashboard and MCP share a short per-instance cache and the same Pacific-date metric definitions.

## Provider references

- [GoHighLevel opportunity search](https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunity/)
- [Twilio Balance resource](https://help.twilio.com/articles/360025294494-Check-Your-Twilio-Account-Balance)
- [Make organization usage](https://developers.make.com/api-documentation/api-reference/organizations)
- [Netlify deploy API](https://open-api.netlify.com/)
- [Netlify team billing usage](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/monitor-usage-for-credit-based-plans/)

## JARVIS agents, Slack and custom instructions

**Agents.** Main, Email, Systems, Development and QC run on Groq. Two optional agents use other providers:

| Agent | Netlify Functions variables | Default model |
| --- | --- | --- |
| Gemini | `GEMINI_API_KEY`, optional `GEMINI_MODEL` | `gemini-2.5-flash` |
| Workers AI | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN` (Workers AI permission), optional `CLOUDFLARE_AI_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |

Main only delegates to an agent whose key is set. "Second opinion" goes to Gemini. "Llama" or "Workers AI" goes to Workers AI.

**Jose in the standalone browser and HighLevel Custom Page.** Ask for a job's stage, due date, proposal PDF, cost sheet, estimate or change orders. Give a name or street address and choose a record when multiple match. Follow-ups such as “when did we send it?” and “open the proposal” use the verified record ID. “List jobs” and “list change orders” show up to five records per page. Routine reads use the Desk directly and don't call a reasoning model. The Jose tab, city chat and signed-in Call Brain use this lookup. Main chat history is scoped to the authenticated sign-in. Configuring a Desk operator for the standalone dashboard starts a separate main chat history for that credential. Previous shared history stays in storage.

Deploy the Desk before MCP. Reuse `ESTIMATING_URL` and `ESTIMATING_ACTION_KEY`. For standalone browser access, set `ESTIMATING_DASHBOARD_USER_ID` in the MCP server environment to the HighLevel user ID of the operator on the Desk access list. The existing dashboard key signs in as that configured Desk operator, so every holder of the dashboard key has that operator’s Desk permissions. For HighLevel sign-ins, Jose uses the individual user ID. Start Estimate and Draft Change Order also require Desk admin access. Confirm in the same chat or call with “confirm.” Opportunity booking remains in the existing booking form.

**Legacy Jose actions (without a configured dashboard operator).** Say or type "draft a change order on 123 Main for the extra back wall", "start the estimate on 9 Elm" or "read my texts from Sam". Jose finds the job through the edge worker across the Demo, Labor, Containers and Change Orders pipelines ("what's the status of 123 Main" lists matches in all four), gets a Desk preview and reads it back. Nothing is written until you say "confirm" within 5 minutes ("cancel" drops it). Change orders need a won Demo job and are created at Customer Requested; nothing goes to the GC. Starting an estimate is Start Estimate with takeoffs skipped, on a Demo job or on a change order at Customer Requested or CO in Progress (which moves to CO in Progress). Texts are read only and need mailbox access; writes need admin. Voice keeps the preview in the voice session, chat keeps it per sign-in in JARVIS storage.

| Part | Setting | Value |
| --- | --- | --- |
| Edge worker (`edge/`, Cloudflare) | KV namespace `CACHE`, `[vars]` in `edge/wrangler.toml` | `npx wrangler kv namespace create CACHE`, paste the id |
| Edge worker | secrets `EDGE_KEY`, `GHL_PIT_TOKEN` (the MCP PIT, not the Desk PIT) | dashboard Settings > Variables and Secrets, or `npx wrangler secret put` |
| Edge worker | optional `LABOR_PIPELINE_ID` | only if the Labor pipeline is not named "Labor" |
| GHL private integration (the MCP one) | scopes | add `conversations.readonly` and `conversations/message.readonly` |
| A2Z MCP (VM and Netlify) | `EDGE_URL`, `EDGE_KEY` | the `https://a2z-jose-edge.<subdomain>.workers.dev` origin and the same key |
| A2Z MCP | `ESTIMATING_URL`, `ESTIMATING_ACTION_KEY` | already set for opportunity booking |

The worker caches job lookups 2 minutes, texts 30 seconds and pipeline stages 1 hour, in memory and in KV (the Cache API does nothing on workers.dev). The Desk preview always reads GHL live, so a stale cache entry can only change which job is offered, never what is written.


**City.** Admins see one robot per agent around HQ, plus up to 2 custom bots and a "+ New bot" robot. Clicking a robot opens its chat. Chats are saved as normal JARVIS threads. The city also has delegation packets, speech bubbles, voice (the browser's own speech recognition and speech synthesis), ratings, plan approval (sandbox only), "Ask JARVIS about this" on every district, **Brief me** (a camera tour with one line per district, plus an optional daily auto run), proactive notes when wins, proposals, runway, alerts or bid invitations change, and robots that walk to a district while one of its alerts is firing.

**Custom instructions.** Use **Instructions** in the city or the JARVIS tab. They are saved in JARVIS storage under `settings/instructions` and added to every agent's system prompt (Groq, Gemini, Workers AI and Slack). Company memory and safety rules still come first.

**Slack.** A single JARVIS bot user.
1. At api.slack.com/apps, create a new app from the manifest `deploy/slack-manifest.yml`. Set its request URL to `https://<operations-domain>/api/slack/events`, then install it to the workspace.
2. In Netlify Functions, set `SLACK_BOT_TOKEN` (`xoxb-`), `SLACK_SIGNING_SECRET`, `SLACK_ALLOWED_USERS` (your Slack member ID, comma separated, required) and optionally `SLACK_BRIEFING_CHANNEL` (a channel ID; invite JARVIS to it). `DASHBOARD_KEY` must be set. Redeploy.
3. DM JARVIS or @mention it. Prefixes: `email:`, `systems:`, `dev:`, `qc:`, `gemini:`, `workers:` or a bot name. You can also use `remember:`, `remember for all agents:`, :+1: / :-1: reactions (feedback), `run plan` (sandbox only), `new chat` and `help`. Events are acknowledged right away and processed by `slack-worker-background`. Messages from users not listed in `SLACK_ALLOWED_USERS` are ignored. The weekday briefing posts at 7:05 AM Pacific (15:05 UTC, so 8:05 AM during daylight saving time).


### Jose model failover

Set `JARVIS_GROQ_BACKUP_MODEL` to a different Groq model available to the existing `GROQ_API_KEY`, such as `openai/gpt-oss-120b` when the primary is `openai/gpt-oss-20b`. The primary is set by `JARVIS_GROQ_MODEL` and defaults to `openai/gpt-oss-20b`. Configure the backup in the VM .env or in the Operations Netlify project's Production Functions environment. Recreate the standalone service to load .env changes. For Netlify, redeploy after changing the Production Functions environment.

Jose's System Diagnostics sphere shows the verified Groq state and recent events. A recovery check runs on the next request after the primary's cooldown. The backup must support the structured output and tool features used by the primary. Open the sphere and select **Refresh** to reload saved results without making a provider test call. Diagnostic records use the existing JARVIS store, with Supabase on the production VM.

For local browser checks, set `JARVIS_PLAYWRIGHT_MODULE` to an installed Playwright module and optionally set `JARVIS_CHROME` to the Chrome executable. Run `node scripts/check-jarvis-circuit.mjs`.
