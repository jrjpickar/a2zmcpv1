# Multi-user rollout: work report

Date: 2026-12-11. Branch `local/multi-user-rollout` (worktree `work/multiuser-wt`, based on `4c2bd67`). Local only: nothing pushed, merged or deployed. Full detail, matrix and checklist: `MULTI-USER-ROLLOUT.md`.

## Status

Server side built and tested. Flutter client logic built and unit tested. No Flutter app has been built or run. On-device speech engine is a stub. No device latency or voice parity measured.

## What was built

- Deactivated directory people are denied on every path (`lib/users.mjs`).
- The shared `DASHBOARD_KEY` is not a person once the directory has users. Opt-out: `A2Z_LEGACY_SHARED_KEY=1`.
- Voice Slack links come from the directory once it has users. `VOICE_SLACK_LINKS` is then ignored. Every turn re-checks the directory.
- Users admin needs a named admin after bootstrap, cannot remove the last admin, records who saved each version.
- Quota and session writes retry with backoff: 40 simultaneous starts went from 8 ok to 40 ok (mocked providers).
- `clientSpeech` turns: sentence events, never server audio.
- `flutter_client/`: single-use Slack link sign-in, push to talk, sentence-by-sentence speech queue, expiry, revocation, reconnect, offline, logout, pinned-hash model store (unpinned files refused).

## Checks run

| Check | Result |
|---|---|
| `deno test -A --no-check --no-lock test/` | 369 pass, 7 fail |
| Same suite on untouched baseline | 348 pass, same 7 fail (report-cache and warmer tests, not investigated) |
| New `test/multi-user-rollout.test.mjs` | 21 pass |
| `flutter pub get` | ok |
| `flutter analyze` | 0 errors, 1 info (deprecated `material.dart` import) |
| `flutter test` | 14 of 14 pass (found and fixed a reconnect bug) |
| `flutter doctor` | Android SDK missing, Xcode incomplete, CocoaPods missing, Intel Mac support being dropped |

Capacity: 40 sessions plus 40 turns in about 175 to 330 ms, heap +2 to 4 MB. Mocked providers, one process, in-memory store. Not a real capacity figure.

## Risks and open items

- Speech engine is a stub. Model URLs and SHA-256 values are blank, so every model file is refused.
- Voice parity with today's Michael voice and phone latency are unmeasured. Device checklist is in section 9 of `MULTI-USER-ROLLOUT.md`.
- Needs a decision from Jesse: what senior admin means in Jose; whether any dashboard data is hidden by role; whether Jose mail becomes per person (needs Inbox changes).
- Desk, Inbox and Dispatch rules were read by explorers, not exercised.
- `X-A2Z-Draft-Mailbox` is not in `repos/a2zemails`; possibly only in `work/inbox-wt`. Unverified.
- Slack admin-link cookie carries no identity, so those admins cannot edit users after rollout.
- Tailscale: not found in code or on this Mac. Jesse says it runs through the Slack socket. Unverified.
- `repos/a2zmcpv1-main` has two newer commits (`ecf5798`, `d1135cb`). Merging this branch needs a rebase.

## Next step

Install Xcode, CocoaPods and an Android SDK. Pin model hashes. Write the sherpa_onnx engine. Run the device checklist. Then decide on merge and deploy.
