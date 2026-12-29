# MCP production readiness and user administration

## User administration

Open the A2Z Operations admin dashboard, then **Admin → People**.

1. Choose **Add user**. Enter a name and the Slack member ID and/or HighLevel user ID. Both IDs must be unique. The UID is generated and retained for the person's history.
2. Select the required permissions. Administrator grants admin dashboard access. Mailbox access permits mailbox data. Desk write access permits mapped Desk operations through their existing confirmation flow.
3. Save the user. To connect a personal MCP client, open **Person keys**, choose the person and one or more roles, and make a key. Copy it immediately and configure the client with the `/mcp` HTTPS endpoint and `Authorization: Bearer <key>`. Only its hash is stored. Keys expire (default 90 days) and can be revoked individually.
4. Choose **Offboard user** when the person leaves. The account is disabled, their sign-in sessions, Slack admin cookies, admin links and voice sessions stop working, and every person key made before the offboarding stays dead, even after reactivation. Chat history remains associated with the UID. Reactivation requires a fresh sign-in and a new key. User records cannot be deleted or restored through configuration rollback.

Once the directory has people, user and key changes need a named admin (HighLevel sign-in, a Slack admin link, or the owner key mapped to a directory person). The shared dashboard key only bootstraps an empty directory, unless `A2Z_LEGACY_SHARED_KEY=1`. At least one active admin must remain.

On the first save, review all imported legacy users and their mappings. The directory becomes authoritative for personal Slack and HighLevel access. The editor starts with any existing directory or `A2Z_USERS` records and imports missing legacy HighLevel and Slack allowlist entries. It uses matching `VOICE_SLACK_LINKS` entries where possible. Until the first save through the upgraded editor, unmapped legacy accounts retain their existing allowlist access. Correct names and IDs before saving. For older records, existing HighLevel admin/mailbox allowlists remain effective until the administrator saves explicit permissions for that user. Slack users with a mapped HighLevel ID can launch voice through `/call-a2z`; set `VOICE_SLACK_TEAM_ID` to pin the authorized Slack workspace. No redeploy is required for subsequent directory changes.

Person-bound access is checked on each new request using the directory cache with a maximum five-second lifetime per instance. The first managed directory save and later identity or permission changes invalidate affected person-bound sessions. The upgraded admin cookie format requires existing Slack admin links to be redeemed again. Keep `DASHBOARD_KEY` as a recovery/service credential. Keep `MCP_KEY` on Netlify and `MCP_AUTH_TOKEN` on the VM for service integrations. Legacy `MCP_TOKENS` remain service credentials. Migrate employee MCP clients to person keys to manage their access in the admin view.

Use the shared Supabase `a2z_jarvis_kv` store on both Netlify and the VM so both instances see the same users. Security configuration reads and writes require the authoritative store. The local memory outbox does not supply stale account permissions.

## Request performance and limits

| Setting | Default | Purpose |
|---|---:|---|
| `MCP_RATE_PER_MINUTE` | 120 | Requests per authenticated client and instance |
| `MCP_CLIENT_CONCURRENCY` | 4 | Concurrent operations per client |
| `MCP_GLOBAL_CONCURRENCY` | 24 | Concurrent admitted operations per instance |
| `MCP_TOOL_TIMEOUT_MS` | 25000 | Tool deadline, including downstream requests |
| `MCP_ALLOWED_ORIGINS` | unset | Additional allowed browser origins, comma-separated |
| `CORE_POOL_SIZE` | 2 on VM, 1 otherwise | PostgreSQL connection pool, maximum 4 |
| `REPORT_PERSIST_CACHE` | 1 on VM | Private atomic source snapshot on the existing volume |
| `REPORT_STALE_MS` | 600000 on VM | Additional stale window for last successful source reads |
| `MCP_READY_SOURCES` | configured primary feeds | Optional comma-separated critical report sources |
| `MCP_TOOL_LOGS` | off | `on` adds a per-call timing line. The `/mcp` audit line (user, tool, outcome) is always written. Neither holds arguments or responses |

Read the compact report with `a2z_operating_report` and `{ "summary": true }`, or request one KPI group using `section` (`funnel`, `labor`, `containers`, `pipelines`, `workforce`, `runway`, `system`). Full reports remain available. Failed transient sources retain the previous successful values until the configured stale limit and identify the failure and last successful read. A VM snapshot speeds restarts within the same Pacific day and configuration. Expired or unauthorized values are discarded.

Use the dashboard System Health view for tool call counts, errors, timeouts, average latency and approximate p95 bounds. `GET /health` checks liveness. `GET /ready` returns 200 only after configured dependencies and the primary report cache are ready. Deployment and health monitoring use the readiness endpoint.

Run the fixture-only benchmark locally.

```sh
node scripts/benchmark-mcp.mjs
node scripts/report-latency-sim.mjs
```

On an approved staging or production endpoint, set `MCP_BENCHMARK_URL` to its HTTPS `/mcp` URL and supply a scoped report/core read token through `MCP_BENCHMARK_TOKEN`. Run `node scripts/benchmark-mcp.mjs --live`. It makes read-only calls at concurrency 1, 2 and 4 and reports p50, p95 and failures. Compare pool size 1 versus 2 on a staging VM. Confirm the 512 MiB container limit, host swap, and error/timeout rates before increasing the pool. Initial targets are cached p95 below 100 ms and core reads below 500 ms.

## Deployment and recovery checks

1. Build and deploy through the existing trusted release pipeline during an approved window. The candidate must pass `/ready`; rollback checks the existing `/health` route so older releases remain recoverable.
2. Configure a named Cloudflare tunnel and DNS hostname to the existing loopback service `http://127.0.0.1:8080`. Use its stable HTTPS origin for `A2Z_ADMIN_ORIGIN`, the HighLevel Custom Page and MCP client configurations. Call Jose uses the private VM origin `https://a2z-mcp.tail24a93f.ts.net` through Tailscale Serve. Set `VOICE_ORIGIN` on Netlify and the VM to the same private origin, or leave the legacy A2Z Netlify or rotating Cloudflare setting temporarily to use the verified private default. Keep Tailscale Funnel disabled. Dashboard and VM must share their existing session signing and user directory configuration. Include the correct Slack team ID. Verify externally that `/ready` succeeds and an unauthenticated `/mcp` request is rejected. Run `MCP_PUBLIC_ORIGIN=https://your-stable-hostname deploy/verify.sh` on the VM during an approved verification window. That script checks private voice HTTPS, public voice rejection, and DNS failover.
3. Sign in with one mapped test user in HighLevel and Slack. Make a viewer person key, confirm tool discovery and report access, and then offboard that test user. Confirm the old token and sessions are rejected. Re-enable only if required.
4. Check the shared Supabase database backup schedule and restore to an isolated staging project. Verify `config:users`, memory keys, metric history and schema migrations. Do not overwrite the running database.

### VM volume backup and isolated restore

Use a protected backup location outside the project checkout. The volume contains business data. Limit access and copy backups to approved protected storage. The commands below require an approved maintenance window and Docker access on the VM.

```sh
sudo docker compose stop a2z-mcp
sudo deploy/backup-data.sh backup /secure/backups/a2z-YYYY-MM-DD.tar.gz
sudo docker compose start a2z-mcp
sudo deploy/backup-data.sh verify /secure/backups/a2z-YYYY-MM-DD.tar.gz
sudo deploy/backup-data.sh restore /secure/backups/a2z-YYYY-MM-DD.tar.gz a2z-restore-test-YYYY-MM-DD
```

The backup command requires a stopped container for a consistent file archive. Restore creates an isolated empty Docker volume and refuses to overwrite an existing volume. Inspect and test the isolated restore before promoting it with a separate approved release. Supabase backups are separate from the VM volume. A successful archive checksum alone does not establish that the production restore is usable.

## Implementation status (2026-12-21, local only)

| Item | Status | Evidence |
|---|---|---|
| Last-good source data on upstream failure | Done | `test/mcp-production.test.mjs` (503 keeps funnel KPIs, marks source stale) |
| Per-client rate and concurrency limits, tool deadline | Done | `test/mcp-production.test.mjs` |
| MCP envelope, header, origin and argument validation | Done | `test/mcp-production.test.mjs`, `test/mcp-telemetry.test.mjs` |
| Dependency readiness (`/ready`) | Done | Both test files; fails closed on store errors |
| Persisted report snapshot | Done | `test/mcp-production.test.mjs` (survives a fresh module, mode 0600) |
| Core pool size | Done (`CORE_POOL_SIZE`) | Query tuning deferred until the staging benchmark shows contention |
| Compact report tool (`summary`, `section`) | Done | `test/mcp-telemetry.test.mjs` |
| Tool latency and error telemetry | Done | `test/mcp-telemetry.test.mjs` (buckets, no argument logging) |
| Admin onboard, ID mapping, offboard, person keys | Done | `test/mcp-production.test.mjs` |
| Backup verify and isolated restore guard | Done locally | `test/deploy-scripts.test.mjs` (checksum, tamper, unsafe volume name). Real VM restore needs an approved window |
| Stable HTTPS ingress | Deferred | Needs a Cloudflare tunnel, DNS and VM changes. Requires approval |
| Live benchmark, pool 1 vs 2 | Deferred | Needs an approved staging endpoint and token |

## Verification options

`deploy/verify.sh` runs observation checks by default. Set `A2Z_VERIFY_ACTIVE_PROBES=1` during an approved window to start the healthcheck service and test public voice rejection. The service can restart systemd-resolved and sends a Healthchecks.io ping. Set `A2Z_VERIFY_DNS_FAILOVER=1` separately to test DNS failover. This temporarily changes IPv6 firewall rules, flushes DNS caches and restarts systemd-resolved. Skipped checks are reported in the output.
