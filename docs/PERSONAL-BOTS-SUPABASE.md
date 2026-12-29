# Personal Jose memory and bots

## Behavior

The city shows Jose for every signed-in dashboard user. Each person can create up to 12 personal bots, choose enabled tasks, edit instructions and select a data source. Cloudflare Workers AI is the default provider. Administrators can also select the existing default JARVIS provider. Tasks guide answers and do not grant permission to write, send mail or schedule work.

Open a city agent and select **Personal memory** to manage standing instructions and saved chats. Feedback and learned rules are scoped to the sign-in and agent. The server derives the identity from the verified session. Shared dashboard keys cannot own personal memory in production. Use individual sign-in or an explicitly linked personal identity.

Previously shared chats, bots and learned rules remain in storage. They are not automatically copied into personal namespaces. Review ownership before any migration. Explicit company memory remains shared and requires administrator access to change.

## Configuration

1. Confirm that `SUPABASE_URL` points to the **a2z-jarvis** Supabase project. Set `SUPABASE_SERVICE_ROLE_KEY` in the server secret manager. Never put this key in browser code or a ZIP.
2. Review and apply `supabase/migrations/20261118000000_a2z_jarvis_kv.sql` in that project if it is not already applied. Verify row-level security and that anonymous and authenticated clients have no table privileges. The server uses `a2z_jarvis_kv` with conditional writes.
3. Set `REQUIRE_SHARED_MEMORY=1` on each production runtime. Configure the existing `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_AI_TOKEN` with the minimum Workers AI permissions. `CLOUDFLARE_AI_MODEL` is optional. Keep existing credentials and encryption settings unchanged.
4. Confirm the existing HighLevel personal sign-in and user directory mappings. A shared dashboard key cannot distinguish people. If a directory mapping changes, review ownership of existing personal records before migrating them.

## Deployment and verification

Obtain approval before deployment. Back up the current application files and database through the approved process. Overlay the update ZIP at the repository root, review the diff, then run the local tests and the existing city build only if city source changes. Deploy through the normal approved pipeline. No deployment or live database migration was performed for this package.

Check readiness, then sign in as two test users. Confirm that both see Jose, each can create a same-named bot, and neither can list or run the other's bot or chat. Run an enabled task, reject a disabled task, and verify a saved instruction persists across sessions. Confirm the corresponding user-scoped records are present in the A2Z table using an authorized server-side inspection. Do not print record contents or credentials. Check Cloudflare quota and Supabase usage against the existing free-tier limits.

## Rollback

Stop the rollout through the approved deployment process. Restore the backed-up application files and remove only files introduced by this update, using the ZIP file list and the pre-update file manifest. Keep the Supabase table and its records. Older code will not automatically read the new personal namespaces. Do not copy personal records into shared keys. If migration or recovery is needed, review ownership and take a backup first.

## Implementation and verification ledger

- Reconciled the supplied live ZIP with available tracked local changes and the local voice-link file. Live hunks were retained where local and live edits conflicted, with compatible local hunks merged.
- Added server-enforced personal bot and memory namespaces, task selection, bounded Workers AI calls, and personal memory controls.
- Added production Supabase requirements, bounded request reads, and trusted proxy address handling. Existing explicit shared company memory remains available to authorized administrators.
- Added a Jose icon to the city team dock. The existing 3D Jose character remains in use.
- Local tests use fixtures and loopback. Live Supabase, Cloudflare, authentication, synchronization latency and production resource use require authorized environment verification. No live records or credentials were changed.

## Local patch commit

The accompanying Git bundle contains a patch commit with the supplied live versions of changed files as its parent. It is a patch-only history, not a full repository checkout. The original working tree and its index were preserved.

In a clean checkout matching the supplied live ZIP, fetch the bundle and cherry-pick the commit identified by `FETCH_HEAD`. Review the diff before deployment. Applying the ZIP and cherry-picking the commit are alternative delivery methods.

```sh
git fetch /absolute/path/a2z-personal-bots-live10.bundle refs/heads/a2z-personal-bots-live10
git cherry-pick FETCH_HEAD
```

## Local checks

Run `node --test $(find test -maxdepth 1 -name '*.test.mjs' | sort)` and `node scripts/validate.mjs` using Node 24. The fixture benchmark is `node scripts/benchmark-sync-fixtures.mjs 1000`. Its measurements cover local JavaScript and a synthetic SQL adapter only. They do not establish production resource savings or synchronization latency.

The synthetic comparison used 500 iterations of `getMemory('main')`, `getBots()` and `listThreads('main')` for one user. The supplied live implementation made 2,000 adapter reads and the update made 1,500, a 25% reduction for this fixture. Neither performed writes. This does not measure database traffic, end-to-end latency or production savings. Timing varied with host load. Run `node scripts/benchmark-personal-memory.mjs 500` to measure the updated implementation locally.

The final local full suite passed 937 of 937 tests with Node 24.24.0. The function-load and sandbox validation passed. Focused personal memory, authorization and mailbox tests also passed. No production verification was performed.

## Identity and retention controls

Private memory requires a verified personal sign-in. Shared dashboard keys and dashboard-key-signed Slack cookies cannot identify a person. Slack personal conversations require a DM and an active directory link. Slack plan execution requires an administrator. The internal Slack capability is bound to the in-process request after the existing signed ingress checks.

The owner key can access personal memory only when `A2Z_OWNER_GHL_USER_ID` and `ESTIMATING_DASHBOARD_USER_ID` identify the same person. Review these settings before enabling owner-key access. A shared key can still perform authorized stateless operations without loading personal memory.

Bot deletion retains a retryable tombstone until cleanup completes. Recreated bots use a different storage role. An already-running request can leave an inaccessible record under a retired role after cleanup. Review the approved retention process if strict physical erasure is required.

Slack admin cookies now use a key derived from the existing `SLACK_SIGNING_SECRET`. Existing Slack sessions signed with the shared dashboard key must sign in again. Keep the Slack signing secret configured on the server. Personal access remains subject to current directory permissions.

## Review provenance

The primary agent performed the initial reconciliation and integration. Luna subagents handled independent remediation and targeted tests. Sol performed independent architecture, security and final reviews. Per-model token accounting was unavailable, so the requested 95/5 allocation could not be verified.
