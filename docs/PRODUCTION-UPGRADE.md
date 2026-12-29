# Production upgrade ledger

## Local implementation

- Correct diagnostics for nested Dispatch rosters, await shared readiness probes, and distinguish registered MCP tools from process-local calls.
- Bound readiness waits and MCP streaming request bodies. Reject unknown inherited argument names. The VM ingress uses socket addresses unless an explicitly trusted proxy is configured.
- Improve Core synchronization health reporting. Add a read-only bid triage queue over Core bids. The queue does not make decisions or mutate records.
- Make disruptive deployment verification checks opt-in. Existing private voice changes remain separate from this upgrade.
- Include the existing JARVIS SQLite child-process limits because they directly address native query hangs and memory pressure. Other existing voice changes remain uncommitted.

## Verification

- `env -i PATH="$PATH" HOME="$HOME" node --test --test-timeout=20000 test/mcp-telemetry.test.mjs test/mcp-scopes.test.mjs test/mcp-production.test.mjs test/core-store.test.mjs` passed 28/28 locally.
- `git diff --check` passed for the MCP runtime, handler and telemetry test changes.
- The combined local suite passed 432/432 with `env -i PATH="$PATH" HOME="$HOME" node --test --test-timeout=20000 test/*.test.mjs`. Socket tests required local socket access. `node scripts/validate.mjs` and `git diff --check` passed. Tests use local fixtures and do not establish production health.
- The isolated proposed-commit source snapshot passed 429/429 with `node --test --test-concurrency=4 --test-timeout=20000 test/*.test.mjs`. The working tree also contains separate voice changes. The snapshot includes the SQLite process limit fix needed for reliable native-query termination.
- The sample MCP benchmark completed 21 calls without errors. `node scripts/benchmark-sync-fixtures.mjs 1000` measures local fixture overhead only. No production resource savings or synchronization latency were measured.

## Release and rollback

Obtain release authorization. Review the complete diff and include only intended files. Do not package environment files, credentials, local data or `.DS_Store` files. Deploy through the established trusted workflow after validation. Confirm the private Tailscale HTTPS origin and shared server-side voice configuration. Check `/ready`, authenticated diagnostics and `core_sync_health` in the authorized environment. Verify Call Jose microphone and audio on a real device.

Core schema and mutation delivery belong to the storage, Desk and Dispatch services. Follow `CORE-SYNC-OPERATIONS.md` for dependencies. Keep MCP on the read-only Core role. Do not enable mutation delivery until the owning services and reconciliation contract are verified.

If verification fails, stop rollout and restore the previous known-good application release through the same deployment workflow. Restore prior application configuration if changed. Check readiness and sync health again. Coordinate any schema or event rollback with the owning service; do not reverse shared database changes from this repository.

The trusted `Deploy to VM` workflow tests candidate images and deploys only from the authorized main branch. Review the local commit and reconcile it with the current release branch before requesting approval to merge or push. The VM release script retains the previous image and attempts an automatic rollback if the candidate fails health checks. If that rollback fails, stop the rollout and have the authorized operator restore the last known-good release through the trusted workflow. A reviewed revert on the release branch can also be deployed through that workflow. Verify `/health`, `/ready`, authenticated diagnostics and `core_sync_health` after recovery. Do not run the opt-in disruptive verification checks without an approved window.

No deployment or production verification was performed for this ledger.
