# Jose local validation

## Status

The integration is local and opt-in. No application installation, production
change, public endpoint or release was made. The Windows worker and the live
Donut transport have not passed acceptance. Do not install this build yet.

## Recovery

The private local recovery directory is /private/tmp/jose-recovery-20261229.
Its Git bundle verified successfully. Source patches and untracked source
hashes were verified. Patch restoration was checked for the dirty root and
routing worktrees. See JOSE-RECOVERED-WORK.md for the inventory.

The installed Jose application and its state were not identified or backed up.
The local source reconstruction is not an installed application backup.
Preserve the recovery directory until a durable authorized backup exists.

## Tests

Node v24.24.0 was used.

- `node scripts/validate.mjs` passed the function, SQL and static build checks.
- The local focused run covered execution, delegation, registry, voice workers,
  failover, existing voice and server tests. It passed 91/91 before the final
  Desk AI guard. The final guard passed its focused regression.
- `node --test test/jose-integrations.test.mjs` passed 4/4 after the guard.
- The full suite was attempted with clean environment and local loopback
  permission. It was stopped during the release-download fixtures. The Mac
  load average exceeded 400 and individual fixtures took 70–106 seconds.
  Full-suite success is unverified. An earlier attempt hit test timeouts.
- `env -i PATH="$PATH" HOME="$HOME" nice -n 15 node --test --test-concurrency=1 --test-timeout=120000 test/jose*.test.mjs test/voice*.test.mjs test/server.test.mjs`
  passed 378/378. The wildcard was expanded before the final outbound workflow
  test file was added. `node --test test/jose-donut-workflows.test.mjs test/jose-integrations.test.mjs`
  passed 7/7 after the final outbound changes.
- The final new-module suite passed 63/63 with local loopback permission.
  The command and output are in the local recovery log
  `final-new-tests-verified.log`. An earlier run hit an oversized-upload
  connection reset. The test now checks the declared length without racing
  a large upload against the server's rejection.

## Synthetic voice measurements

`node scripts/benchmark-jose-voice.mjs` ran 50 failovers and 50 failbacks
with in-memory mock transports. All 100 selected the expected worker.

- Failover p50 0.449 ms, p95 1.587 ms.
- Failback p50 0.329 ms, p95 2.608 ms.
- Process CPU 122.791 ms. RSS 40,062,976 to 54,673,408 bytes.
- External inference calls 0.

These numbers measure controller overhead only. They do not measure speech
latency, network latency, Windows CPU/RAM, model performance or office
reliability.

## EstimatorPC

Tailscale reported EstimatorPC online with Windows as its OS. Strict SSH
verification had no trusted host key. The Tailscale SSH attempt did not
complete and was stopped. No Windows/WSL inspection, service installation,
restart, locked-desktop test or reboot was performed. CPU, RAM, disk, network
throughput, installed models and workload remain unverified.

The private worker host, systemd unit and Windows task registration template
are supplied for review. They are not installed. Verify device policy,
private TLS and ACLs, actual provider retention, resource limits and office
authorization before enabling them. The Windows startup script is untested.

## Models and QC

Implementation agents were requested with `gpt-6-luna`. The final
independent review used `gpt-6.2-sol`. Sol identified and verified fixes for
Deep authorization, local voice reasoning, Desk AI routing, stream errors,
and scope enforcement. No paid provider or live model was called by the
synthetic tests. The parent agent's model identifier was not exposed.

## Rollback

The isolated integration clone is at /private/tmp/jose-integration-20261229.
To undo the source commit after review, use `git revert <integration-commit>`
in that clone. No installed version was changed, so there is no installation
rollback command yet. Before any installation, record and verify the actual
application and state backups and their restore commands. See the contract
for service and task rollback guidance.
