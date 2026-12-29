# Agent context

## Current work

This checkout contains a local MCP production-hardening and private voice upgrade. Read `HANDOFF.md` for session state and `PRODUCTION-UPGRADE.md` for the implementation ledger. Inspect `git status` and the diff before editing. Preserve unrelated work and exclude local artifacts from deliveries.

## Boundaries

- MCP owns its tool registry, diagnostics, request limits and read-only Core queries.
- Estimating Desk and Dispatch own operational mutations. The bid triage queue is read-only.
- The storage repository owns Core DDL, reconciliation and schedules. See `CORE-SYNC-OPERATIONS.md` for rollout dependencies.
- Voice uses the configured private HTTPS origin and server-side credentials. Never expose keys in URLs or logs.
- No production changes, deployment, push or live mutation without authorization.

## Validation

Run targeted tests for affected modules, then the full suite and `node scripts/validate.mjs`. Check `git diff --check`. Report local results separately from production verification. See the upgrade ledger for the latest results.

Use targeted source searches when `graphify-local` is unavailable. Do not load complete graph files or index sensitive content. Preserve the existing handoff checkpoint markers.
