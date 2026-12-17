# Multi-user rollout for Jose (local branch `local/multi-user-rollout`, nothing deployed)

Status: server changes built and tested locally. Flutter client: Dart logic analyzed and unit tested (14 tests pass, 1 info notice); **no app has been built or run** and no speech engine exists yet. Nothing pushed, merged or deployed.

## 1. What changed

| Area | Change | File |
|---|---|---|
| Revocation | A deactivated directory person is denied on every path. Before, a deactivated person with a valid HighLevel sign-in fell back to the legacy path and kept access. | `lib/users.mjs` |
| Shared key | Once the directory has users, the shared `DASHBOARD_KEY` cannot open a call, act on the Desk, or edit users. `A2Z_LEGACY_SHARED_KEY=1` is the explicit, temporary opt-out. An empty directory behaves as before. | `lib/users.mjs`, `voice.mjs`, `behavior.mjs` |
| Voice identity | Slack-to-person links come from the directory when it has users. `VOICE_SLACK_LINKS` is then ignored. Every turn re-checks the live directory. | `lib/voice/state.mjs`, `voice.mjs`, `slack-voice.mjs`, `server/slack-socket.mjs` |
| Admin interface | Users edits need a named admin once users exist, cannot remove the last admin, and record who saved each version. Uses the existing "Jarvis behavior" panel. | `behavior.mjs`, `lib/behavior.mjs` |
| Capacity | Quota and session writes retry with a short random backoff (24 tries). 40 simultaneous starts went from 8 ok to 40 ok. | `lib/voice/state.mjs` |
| Native client | `clientSpeech` turns: sentence events, never server audio. | `voice.mjs` |
| Flutter client | Sign-in by single-use Slack link, push to talk, sentence-chunked speech, expiry, revocation, reconnect, logout. | `flutter_client/` |
| Tests | 21 new server tests, 14 Dart tests (all pass). | `test/multi-user-rollout.test.mjs`, `flutter_client/test/` |

Roles used are the ones that already exist. No new hierarchy was added.

## 2. Permission matrix (Jose side, tested)

`report` = operating report (same data the dashboard gives any signed-in person). `deskRead` = any person on the Desk access list. `deskWrite` = sign-in admin **and** directory `deskAdmin`. `mailbox` = the sign-in's own mailbox flag.

| Person | report | deskRead | deskWrite | mailbox |
|---|---|---|---|---|
| user | yes | yes | no | only if mailbox flag |
| admin, `deskAdmin` false | yes | yes | no | only if mailbox flag |
| admin, `deskAdmin` true | yes | yes | yes | only if mailbox flag |
| `deskAdmin` true, not a sign-in admin | yes | yes | no | only if mailbox flag |
| role named `senior-admin` only | yes | yes | no | only if mailbox flag |
| deactivated | no | no | no | no |
| Slack ID not in directory (forged) | no | no | no | no |
| shared dashboard key, users exist | no Desk, no voice | no | no | n/a |

Negative tests that pass: forged Slack ID, forged/tampered launch link, unknown call token, env-only voice link, deactivated person mid-call, another person's pending Desk action, shared key after rollout, last-admin removal, concurrent isolation.

**Not tested here (read from code by explorers, not exercised):** Desk, Inbox and Dispatch enforce their own rules. Desk: stored `admin`/`estimator`, senior = hard-coded owner plus `SENIOR_ADMINS`. Inbox: only senior (env `SENIOR_ADMIN_EMAILS`) vs everyone, each person limited to their own mailbox. Dispatch: senior (env + owner), admin, user, viewer, blocked.

## 3. Gaps that need your decision (no extra privilege granted meanwhile)

1. **Senior admin has no definition in Jose.** It is an env list in Desk and Dispatch, a boolean in Inbox. Same word, three meanings. A role named `senior-admin` in the Jose directory grants nothing. Decide whether Jose should read the same senior lists.
2. **Dashboard data has no per-role visibility rule.** The report is identical for every signed-in person. Voice matches the dashboard. Say if finance or hours should be hidden from some roles.
3. **Mailbox scope for Jose** is one fixed mailbox (`MCP_IONOS_EMAIL`) on the Inbox side. Jose's mail is not per person. Per-person mail via Jose needs Inbox changes. Offboarding in the Inbox team directory does not stop MCP mail reads.
4. **Desk `jose_write`**: Desk's `jarvis-actions` checks the actor and the `admin` role for scoped writes, but the explorer flagged an unscoped write path guarded by the key only. Jose now sends scoped writes whenever a person is resolved. Confirm Desk rejects the unscoped path.
5. **`X-A2Z-Draft-Mailbox`** is in the release notes but not in `repos/a2zemails`. It is probably only in worktree `work/inbox-wt`. Not verified.
6. **Slack-link admin cookie** carries no person. After rollout those admins cannot edit users from that cookie. HighLevel admins can.
7. **Tailscale (unverified):** Jesse says Tailscale operates through the Slack socket. The code shows no Tailscale. `server/slack-socket.mjs` only opens an outbound `wss://` connection to `*.slack.com` (it rejects any other host) and answers `/call-a2z` with a link to `VOICE_ORIGIN`. Nothing in the repo or on this Mac mentions Tailscale. The live speech path is Codex's native CPU Kokoro service plus a reverse SSH link through Google Cloud to the VM. If `VOICE_ORIGIN` is a tailnet HTTPS host, phones must be on Tailscale and the Flutter app must be built with that same `A2Z_ORIGIN`. A Tailscale address is never treated as a person: identity is the Slack link.

## 4. Architecture: two different things

- **Browser, shared speech (current):** the browser listens and plays. One Mac hosts the Michael voice for everyone through a private link to the VM.
- **Flutter, on-device speech (chosen):** the phone or Mac runs speech itself (Kokoro, STT, VAD via sherpa_onnx). The server only sees text and enforces identity. No daemon, tunnel or speech server is installed on employee devices.

The browser client and shared Mac service are left intact. They are not removed.

Platform limits: iOS and browsers allow no background microphone or wake word, so the app is push to talk and stops listening when backgrounded.

## 5. Onboarding, changes, offboarding

Onboard:
1. Create the person in the "Jarvis behavior" panel (key `users`): `uid` (`u_` + 10 chars), `name`, `ghlUserId`, `slackUserId`, `deskAdmin`, `roles`, `active: true`. Add their GHL ID to `GHL_MARKETPLACE_ALLOWED_USERS`; add to `GHL_MARKETPLACE_MAIL_USERS` / `_ADMIN_USERS` only if that is their existing access.
2. Add them to the Desk access list, Inbox team and Dispatch as those systems require. Jose does not do this.
3. They run `/call-a2z` in Slack and open the link.

Change: edit `roles` / `deskAdmin` in the same panel. Effect starts within 60 seconds (directory cache) and ends live calls at the next turn.

Offboard: set `active: false` there. Their next voice request returns 401/403, new links are refused, Desk writes stop. Then also remove them from Desk, Inbox, Dispatch and the GHL env lists. Inbox MCP mail is not stopped by Inbox offboarding.

## 6. Deployment requirements (not done)

- Merge to `main` reaches the VM and shares it with LCP. Needs your approval.
- Create the directory (`config:users` or `A2Z_USERS`) with at least one active admin **before** enabling. Until then behavior is the old behavior.
- Set `A2Z_LEGACY_SHARED_KEY=1` only temporarily if something still calls with the shared key.
- Flutter: SDK, pinned dependencies, pinned model URLs and SHA-256, `A2Z_ORIGIN`, platform permission strings, store or TestFlight distribution, a real-device test.
- Netlify/VM env reload as in `JOSE-BUILD-SUMMARY.md`.

## 7. Measured capacity (server, mocked providers)

One process, in-memory store, providers mocked with 40 ms latency: 40 simultaneous sessions plus 40 turns in about 175 to 330 ms, heap +2 to 4 MB, all isolated, daily quotas refused extra sessions and turns. This does **not** measure real speech, real model providers or Netlify Blobs. No supported-scale claim is made. Real limits: daily quotas (`VOICE_DAILY_SESSIONS`, `VOICE_DAILY_TURNS`), 10-minute sessions, 20 turns per session.

## 8. Explicit limitations

- Flutter: Dart logic is tested, but no app has been built. This Mac cannot build one yet: `flutter doctor` shows no Android SDK, incomplete Xcode (command line tools only), no CocoaPods, and Flutter warns it is dropping Intel Mac support. The on-device speech engine is a stub. Model hashes unpinned (files refused). No latency or voice-parity numbers exist for any phone. Voice parity with today's Michael voice is unknown: a different engine runs on the phone. Browser Kokoro on one Mac took about 28 s for 8 s of speech, so phone speed must be measured before promising anything.
- Full server suite: 7 tests fail identically on the untouched baseline and on this branch (report cache and warmer). Not investigated.
- Desk, Inbox and Dispatch rules were read, not exercised. Their repos were not changed.
- Existing browser speech-to-text sends audio to the browser vendor (approved by Jesse). The Flutter path sends none.

## 9. Device test checklist (UNMEASURED, someone must run it)

No latency or voice number below exists yet. Do not promise any until these are filled in.

Per device (one recent iPhone, one Android phone, one Mac, plus the oldest phone anyone will use):
1. Install the build. Confirm first run downloads the models and each file passes its SHA-256 check. Confirm a build with an unpinned hash refuses to speak.
2. Slack `/call-a2z`, open the link on the device. Confirm one sign-in only: reusing the link must say it was already used.
3. Microphone: deny the permission, then allow it. Confirm the message and recovery without restarting.
4. Ask "What is our runway?" five times. Record time from releasing push to talk to the first spoken word, and total time. Compare with today's native Michael voice on the same question.
5. Listen for the 4.8 kHz and 9.6 kHz whine that browser GPU Kokoro had. Record yes or no.
6. Judge the voice against today's Michael voice by ear (same five sentences). Record better, same or worse. Do not call it parity unless the person who uses it daily agrees.
7. Talk over Jose and press Stop. Confirm speech stops at once and the next question works.
8. Background the app during a reply, then return. Confirm listening stopped and the call re-checks itself.
9. Airplane mode mid-call, then back online. Confirm a clear offline message, then Reconnect works.
10. Wait out the session (default 10 minutes) and confirm the app asks for a new link.
11. In the admin panel set the person `active: false` during a call. Confirm the next turn ends the call with the access-turned-off message. Set them active again and confirm a new link works.
12. Sign out. Confirm the server call ends and a second device cannot reuse the token.
13. Battery and heat over a 10 minute call. Record both.
14. Two people on two devices at once. Confirm neither sees the other's replies or pending actions.

## 10. Flutter verification status

Run: `flutter pub get` (ok), `flutter analyze` (1 info: `material.dart` import deprecated in Flutter 3.50, no errors), `flutter test` (14 of 14 pass). The tests caught and fixed one real bug (reconnect did not finish ending an expired call). Not run: any app build, any device, sherpa_onnx. Package versions come from `flutter pub get` and are in `pubspec.lock`.
