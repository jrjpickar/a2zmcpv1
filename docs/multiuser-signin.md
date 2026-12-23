# Multi-user sign-in for A2Z MCP (design and v1 status)

Local branch `local/mcp-multiuser-signin`. Nothing pushed, merged or deployed.

## Problem

The Donut Mac app must sign in once per person and hold no GHL, Twilio or Slack keys. Each person needs a name the server can audit, a role that limits tools, and a way for an admin to turn them off.

## Where this fits Netlify

`netlify/functions/mcp.mjs` is stateless. It reads `MCP_KEY`, `DONUT_KEY` and `MCP_TOKENS` from the function environment on each request. It has no database of its own. A token store would need Netlify Blobs or the core database, plus an admin surface to edit it. That is new infrastructure.

## Options

| | A. Per-user bearer tokens (built, v1) | B. OAuth 2.1 + PKCE, loopback redirect |
|---|---|---|
| Sign-in | Admin gives each person one long token. App stores it in the macOS Keychain. | App opens the browser, person signs in, app gets a short access token and a refresh token. |
| Users live in | `MCP_TOKENS` env JSON (hash, user, role, expires, revoked) | A users table plus a refresh-token table (Blobs or core DB) |
| Add a user | Mint token, add one JSON entry, redeploy | Admin adds the person to the identity provider or users table |
| Revoke | Set `"revoked": true`, redeploy. 401 on the next call. | Delete the refresh token. Access ends within the access-token lifetime. |
| Expiry | Optional `expires` per token | Built in (short access token) |
| New code | About 40 lines in `mcp.mjs` (done) | Authorize page, token and refresh endpoints, PKCE check, session store, an identity provider to prove who the person is |
| Risk | A leaked token works until revoked. No second factor. | More parts to get wrong. Needs a real login provider (the repo has none for MCP). |

## Recommendation

Ship A now. It meets the need: one sign-in per person, no vendor keys in the app, per-user audit, per-user revoke. Leave B as the next step. Do not build an identity provider from scratch. If B is wanted later, use a hosted provider for the login (HighLevel or Slack sign-in already exist elsewhere in A2Z) and let `scopesFor` accept its access token as one more source. The role, `user` and audit code from A stays unchanged.

Weak points of A to accept or fix later: tokens are long-lived, so set `expires` (90 days is a sensible default) and rotate on offboarding. A revoke needs a Netlify env change and redeploy, which takes about a minute.

## How an admin works with A

Mint a token (the person gets the token once; only the hash is stored):

```bash
node -e "const t=require('crypto').randomBytes(32).toString('base64url');console.log('TOKEN',t);console.log('SHA256',require('crypto').createHash('sha256').update(t).digest('hex'))"
```

Add an entry to the `MCP_TOKENS` env var (JSON array, the old entries keep working):

```json
{ "name": "dana-donut", "sha256": "<SHA256 above>", "expires": "2027-03-31",
  "user": { "id": "dana", "display": "Dana", "role": "estimator", "ghlUserId": "<her GHL user id>" } }
```

- `role`: `viewer`, `dispatcher`, `estimator`, `comms`, `admin`. If the entry also has `scopes`, those win.
- `ghlUserId` (optional): Jose Desk tools act as this person, as before.
- Revoke: add `"revoked": true`, or delete the entry, and redeploy. Expired or revoked tokens get 401.
- Offboard also: remove the person from the Desk, Dispatch and GHL as today. MCP only controls MCP access.

| Role | Scopes |
|---|---|
| viewer | `report:read`, `ops:read`, `ops:sms:write` |
| dispatcher | `report:read`, `core:read`, `ops:read`, `ops:slack:write`, `ops:sms:write` |
| estimator | `report:read`, `core:read`, `desk:read`, `ops:read`, `ops:slack:write`, `ops:sms:write` |
| comms | `ops:read`, `ops:slack:read`, `ops:conv:read`, `ops:slack:write`, `ops:sms:write` |
| admin | every scope |

Sends are hidden and refused unless `MCP_SEND=on`. Every role may use `sms_send` (limits are per person). Every role except viewer holds `ops:slack:write`, but `slack_post` and `slack_reply` work only for a person whose Slack is linked (see `docs/slack-as-person.md`).

No role except admin has `mail:read`, `mail:draft` or `desk:write`. This is tested. On an admin-made person key, mail comes from the person's **Their mailbox** switch and not from a role (see below).

## Admin-made person keys (built, replaces editing `MCP_TOKENS` for people)

Admin opens **Person keys** in the dashboard settings (next to Jarvis behavior), picks a person from the users list, ticks one or more roles, optionally sets an expiry (default 90 days, max 400) and a label, and presses **Make key**. The key (`a2z_...`) is shown once. Give that one key to the person; the Donut app sends it as `Authorization: Bearer`.

- Stored: SHA-256 of the key only, in the Jarvis store (`config:keys`). Needs no redeploy. Max 5 active keys per person, 500 in all.
- Identity: the key points at the person's directory record (`users`). Their GHL user id and Slack user id come from there, so Jose Desk tools act as them and nothing is held in the app. `whoami` shows `id, display, role, roles, ghlUserId, slackUserId, slackLinked, accounts, scopes, access`.
- Limits: a key never gives more than the person has now. The admin role works only while the person is an administrator, and mail tools only while they have mailbox access. Both are checked on every request.
- Mail: **Their mailbox** on in People gives every key of that person `mail:read` and `mail:draft`, for their own mailbox only, whatever roles the key has. Off takes both away, admin role included. No key has to be made again. A change takes up to 60 seconds (the directory cache). It does not open customer texts: `jose_read_texts` also needs `ops:conv:read` (the comms role) on a person key.
- Brain: **Brain snapshot** on in People gives that person's keys the read-only `brain_snapshot` tool and its view. Off by default. `BRAIN_SNAPSHOT_USERS` keeps working. Someone who is not an administrator gets the company numbers, open alerts (the dashboard fields) and Jose's voice rules. Jose memory, bots and custom instructions say "Only administrators see this part."
- `whoami` also returns `access: { mail: { on, drafts, code, reason }, brain: { on, code, reason }, conversations: { on, code, reason } }`. When something is off, `reason` says who has to change what. Codes: `mailbox_off`, `no_scope`, `no_comms_role`, `not_linked`, `no_email`, `lookup_denied`, `lookup_failed`, `not_set_up`, `brain_off`. `conversations.on` means the key may ask; HighLevel can still refuse, and then the tool error names the scope.
- Roles: one or more of viewer, dispatcher, estimator, comms, admin. Scopes are the union.
- Revoke: **Revoke** next to the key. Takes effect on the next request. Deactivating the person in the users list also stops all their keys (up to 60 seconds, the directory cache).
- Who may make keys: same rule as editing users. A named admin once the directory has people. The shared dashboard key only works while the directory is empty or `A2Z_LEGACY_SHARED_KEY=1`.
- Endpoint: `GET/POST /api/keys` (`{action:'create', uid, roles, expires?, label?}`, `{action:'revoke', id}`).
- Linked identity: the server acts as the person using the directory's GHL and Slack ids. Slack sends use the person's own Slack user token, linked by an admin (`/api/slack-link`, see `docs/slack-as-person.md`). Not built: the Slack OAuth consent screen itself, and any GHL OAuth per person.
- `MCP_TOKENS` still works for service tokens and the old format.

## Per-person mailbox

The mail tools (`a2z_mail_*`, `email_*`) use shared server tokens. For a person key the MCP sends `X-A2Z-Mailbox: <their GHL email>`. The Inbox then opens only that mailbox, under its Team access rules, and returns the same mailbox in the reply (`X-A2Z-Mailbox` header, or `_meta.mailbox` from the email app). If any check fails, the call is refused:

- the person's email is not found
- the Inbox refuses the mailbox (not active, or no saved password)
- the reply names a different mailbox, or no mailbox

The dashboard, the agents (web and Slack) and Call Jose follow the same rule (`signInMailbox()` in `lib/caller-mailbox.mjs`). The mailbox comes from the verified HighLevel session or the linked Slack user, never from the request, the prompt or a model reply. The `mailbox` permission is still required. Counts, queues, summaries, email numbers, contacts and drafts are for that person's mailbox. Caches are keyed by mailbox, and a person's Email agent snapshot is held in memory for up to 15 minutes and never saved. The saved snapshot (`mail/snapshot`), the 30-minute sync and the live feed on the VM are the default mailbox and serve `DASHBOARD_KEY` and `DONUT_KEY` only. Saved answers made from mail carry their owner; everyone else sees a short notice in place of the text.

A refused call never falls back to the default mailbox. Jose chat does not read the default mailbox for a person. `MCP_KEY`, `DONUT_KEY` and service tokens with no person keep the default mailbox (`MCP_IONOS_EMAIL` on the Inbox).

## Account mapping (GHL user id)

One GHL user id per person links them across systems. It lives in the users list (`ghlUserId`). `whoami` returns `accounts`:

| System | Account key | Source |
|---|---|---|
| Estimating Desk | GHL user id (the Desk access list also matches by email) | users list |
| Dispatch board | GHL user id | users list |
| Email Inbox | the person's email (Inbox keys mailboxes by email; its GHL sign-in carries the user id) | read live from the GHL users API, cached 5 minutes |

Email is deliberately not stored in the users list (that module keeps email out of scope). If the GHL lookup fails, `email.lookup` says `unavailable`, `not_found` or `not_configured` and `address` is null. This maps identity only. It does not prove the person has access in each system; the Desk access list, Dispatch roles and Inbox team list still decide that. `ops_estimating_pipeline` accepts `owner: "me"` for the caller's own bids.

## Audit

Each `tools/call` writes one JSON line to the function log: `{ event, ts, user, tool, ok }`. `user` is the user id (`admin-key` for `MCP_KEY`, `owner-key` for `DONUT_KEY`, the directory `uid` for a person key). Arguments, results, tokens and hashes are never logged. An unknown or not-allowed tool logs `tool: "unknown"`.

## Donut app side

Store the token in the Keychain. Send `Authorization: Bearer <token>` to `/mcp`. Call `whoami` after sign-in to show the name and role and to detect a revoked token (401). Use the `ops_*` tools for the Ops panels (contract in the work report).
