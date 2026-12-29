# Core synchronization operations

MCP reads Core through `CORE_READER_DB_URL` when `USE_CORE_STORAGE=true`. The role must be `jarvis_reader`. Queries run in read-only transactions with an eight-second statement timeout. Core failures are surfaced without falling back to GoHighLevel.

## Health

Call `core_sync_health` to inspect the latest Core sync state. A healthy result requires successful, recent runs for GHL, Dispatch, Twilio, and Ledger. Missing sources appear in `missingSources`; missing, invalid, future, or expired success timestamps appear in `staleSources`. GHL, Dispatch, and Twilio have 90-minute freshness limits. Ledger has a three-hour limit. These limits allow for delays beyond the schedules in the Core migration. A source with a non-`ok` status or consecutive failures also makes the result unhealthy.

Health reflects the recorded sync state, and does not prove that individual source records match. Check the source application and the Core sync function when a source is missing, stale, or partial. The MCP report reads a bounded Core snapshot on refresh. It does not maintain a separate durable incremental replica.

## Ownership and rollout

The `a2z-storage` repository owns the Core schema, reconciliation functions, and schedules. Estimating Desk and Dispatch own delivery of confirmed GHL mutations and their application outboxes. MCP sends creation requests to the existing Desk bridge and must retain the read-only Core credential.

Before enabling immediate opportunity delivery, verify the Core opportunity-events migration and reconciliation function, the matching Desk and Dispatch releases, and the Make response mappings described in `a2z-storage/docs/OPPORTUNITY_EVENTS.md`. Enable the application flags only after those dependencies are deployed. Keep credentials server-side. Verify real sync state and mutation delivery in the authorized environment. Local tests use a fake SQL client and do not verify deployed roles, schedules, or external delivery.
